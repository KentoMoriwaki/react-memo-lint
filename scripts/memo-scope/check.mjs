import { primitiveCuts } from "./primitive.mjs";
import { traverse, types as t } from "@babel/core";
import { compileSource } from "../../dist/compile.js";
import { parse, parseCompiled, inspect, nameOf } from "../../dist/inspect.js";
import { analyze } from "../../dist/memo-lint/analyze.js";
import { graph, schedule, statements } from "./graph.mjs";

function observe(file, source) {
  const result = compileSource(file, source, { sourcemap: true, memoIr: true });
  const error = result.events.find((e) => e.kind === "TransformError");
  if (error) throw new Error(error.reason);
  const events = new Map(
    result.events.filter((e) => e.kind === "CompileSuccess").map((e) => [e.fnLoc.start.index, e]),
  );
  if (!events.size) return [];
  const dropped = analyze(file, source, result, undefined, { vite: true }).filter(
    (f) => f.rule === "no-dropped-memoization",
  );
  const compiled = new Map();
  traverse(parseCompiled(file, source, result), {
    Function(p) {
      const id = nameOf(p);
      if (id?.loc) compiled.set(id.loc.start.index, p);
      p.skip();
    },
  });
  const functions = [];
  traverse(parse(file, source), {
    Function(fn) {
      fn.skip();
      const id = nameOf(fn),
        event = events.get(fn.node.start),
        generated = compiled.get(id?.start);
      if (
        !id ||
        !event?.memoIr ||
        !generated ||
        !fn.get("body").isBlockStatement() ||
        nameOf(generated)?.name !== id.name
      )
        return;
      const st = statements(fn);
      const renderCalls = new Map();
      const rows = inspect(fn, generated, event, {
        intrinsicJsx: true,
        expressions: true,
        renderCalls,
        includeCovered: true,
      }).filter((r) => r.guardId !== null);
      const { line, column } = fn.node.loc.start;
      const lost = dropped.filter(
        (d) => d.functionLoc?.line === line && d.functionLoc.column === column,
      );
      functions.push({ fn, name: id.name, st, rows, renderCalls, lost, hir: event.memoIr.hir });
    },
  });
  return functions;
}

// Expand through cache tests first, then through uncached declarations.
// Props, state and hook results are leaves.
function conditions({ st, rows, renderCalls }) {
  const stable = new Set(),
    edges = new Map();
  for (const s of st) {
    if (!s.hook) {
      for (const name of s.names) edges.set(name, s.reads);
    } else
      for (const { id, init } of s.node.declarations ?? []) {
        const h = init?.callee?.name ?? init?.callee?.property?.name;
        if (
          /^use(State|Reducer|Transition|ActionState|Optimistic)$/.test(h) &&
          id.type === "ArrayPattern"
        )
          stable.add(id.elements[1]?.name);
        if (h === "useRef") stable.add(id.name);
      }
  }
  const bindings = new Map(
    st.flatMap((s) =>
      Object.values(t.getOuterBindingIdentifiers(s.node)).map((id) => [id.start, id.name]),
    ),
  );
  for (const r of rows) if (bindings.get(r.start) === r.name) edges.set(r.name, r.deps);
  return [
    ...rows,
    ...Array.from(renderCalls, ([start, deps]) => ({ start, deps, unit: "call" })),
  ].map((r) => {
    const roots = new Set(),
      seen = new Set();
    function expand(ref) {
      const name = ref.split(/[?.\[]/, 1)[0];
      if (seen.has(name) || stable.has(name)) return;
      seen.add(name);
      if (edges.has(name)) for (const dep of edges.get(name)) expand(dep);
      else roots.add(name);
    }
    r.deps.forEach(expand);
    return { ...r, roots };
  });
}

// All candidates in a file share one verification transform. Map sites back
// by offsets within moved statements, even for repeated names or JSX tags.
function rewrite(source, plans) {
  let text = "",
    cursor = 0;
  const offsets = [];
  function append(from, to) {
    offsets.push([text.length, from]);
    text += source.slice(from, to);
  }
  for (const { before, order, cuts } of plans) {
    for (const [i, s] of order.entries()) {
      const slot = before.st[i];
      if (s === slot && !cuts.has(s)) continue;
      append(cursor, slot.node.start);
      cursor = slot.node.end;
      const { start, end } = s.node;
      const cut = cuts.get(s);
      if (cut) {
        const { id } = s.node.declarations[0];
        const split = id.start + id.name.length;
        offsets.push(
          [text.length, start],
          [text.length + id.start - start + cut.raw.length, split],
        );
        text += cut.replacement;
      } else {
        append(start, end);
        if (t.isVariableDeclaration(s.node) && !text.endsWith(";")) text += ";";
      }
    }
  }
  append(cursor, source.length);
  function original(pos) {
    const [at, from] = offsets.findLast(([at]) => at <= pos);
    return pos - at + from;
  }
  return { text, original };
}

function compare({ before, cuts }, after, original) {
  if (!after || after.lost.length > before.lost.length) return;
  for (const { raw } of cuts.values()) {
    if (!after.rows.some((r) => r.unit === "value" && r.name === raw)) return;
  }
  const key = (r, pos) => r.unit + ":" + pos;
  const next = new Map(conditions(after).map((r) => [key(r, original(r.start)), r]));
  const changes = [];
  const initializers = new Map(
    before.st.flatMap((s) => (s.node.declarations ?? []).map((d) => [d.id.start, d.init])),
  );
  for (const r of conditions(before)) {
    const n = next.get(key(r, r.start));
    if (!n) {
      // A simple read can move outside the guard. Calls are tracked
      // independently, e.g. when only .length moves out of a cache.
      if (["call", "function", "jsx"].includes(r.unit)) return;
      if (r.unit === "value") {
        const init = initializers.get(r.start);
        if (
          t.isCallExpression(init) ||
          t.isNewExpression(init) ||
          t.isArrayExpression(init) ||
          t.isObjectExpression(init)
        )
          return;
      }
      continue;
    }
    if (!n.roots.isSubsetOf(r.roots)) return;
    if (r.unit !== "call" && n.roots.size < r.roots.size)
      changes.push({
        line: r.line,
        name: r.name,
        before: r.roots.size,
        after: n.roots.size,
        removed: [...r.roots.difference(n.roots)],
      });
  }
  if (changes.length) return changes;
}

function suggestion({ before, order, cuts }, changes) {
  const moves = [];
  for (let i = 0; i < order.length;) {
    if (order[i] === before.st[i]) {
      i++;
      continue;
    }
    const from = i;
    // Include fixed points between the ends of a swap.
    let end = order[i].index;
    while (i <= end) end = Math.max(end, order[i++].index);
    const describe = (s) => "L" + s.node.loc.start.line + " " + s.names.join(", ");
    moves.push({
      before: before.st.slice(from, i).map(describe),
      after: order.slice(from, i).map(describe),
    });
  }
  const conversions = Array.from(cuts, ([s, { replacement }]) => ({
    line: s.node.loc.start.line,
    replacement,
  }));
  return { name: before.name, line: before.fn.node.loc.start.line, moves, conversions, changes };
}

export function check(file, source, { orderOnly = false } = {}) {
  const observations = observe(file, source);
  const plans = [];
  for (const before of observations) {
    const { st, hir } = before;
    if (!st.some((s) => s.movable)) continue;
    const g = graph(st, hir);
    if (!g.ranges.length) continue;
    const cuts = orderOnly ? new Map() : primitiveCuts(file, source, before, g.mutations);
    const order = schedule(st, g, cuts);
    if (cuts.size || order.some((s, i) => s !== st[i])) plans.push({ before, order, cuts });
  }
  const reports = [];
  if (plans.length) {
    const { text, original } = rewrite(source, plans);
    const after = new Map(observe(file, text).map((f) => [original(f.fn.node.start), f]));
    for (const plan of plans) {
      const changes = compare(plan, after.get(plan.before.fn.node.start), original);
      if (changes) reports.push(suggestion(plan, changes));
    }
  }
  return {
    functions: observations.length,
    candidates: plans.length,
    compiles: plans.length ? 2 : 1,
    reports,
  };
}
