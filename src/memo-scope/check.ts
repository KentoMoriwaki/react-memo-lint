import { primitiveCuts, replacement } from "./primitive.js";
import { traverse, types as t } from "@babel/core";
import { compileSource } from "../compile.js";
import { parse, parseCompiled, inspect, nameOf, InspectionError } from "../inspect.js";
import { analyze } from "../memo-lint/analyze.js";
import { delayClosures, graph, schedule, statements } from "./graph.js";

import type { Compilation, Position } from "../compile.js";
import type { Finding } from "../memo-lint/memo-lint.js";
import type { MemoIR } from "../memo-lint/ir.js";
import type { Fn, Statement } from "./graph.js";
import type { Cuts } from "./primitive.js";

type Row = ReturnType<typeof inspect>[number];
interface Candidate {
  fn: Fn;
  name: string;
  st: Statement[];
  hir: MemoIR["hir"];
}
export interface Observed extends Candidate {
  rows: Row[];
  renderCalls: Map<number, string[]>;
}
interface Proposal {
  order: Statement[];
  cuts: Cuts;
}
interface Plan extends Proposal {
  before: Observed;
}
interface Edit {
  range: [number, number];
  text: string;
  loc: Position;
}

export function candidates(
  file: string,
  source: string,
  result: Compilation,
  {
    findings,
    include,
    observedSource,
  }: { findings?: Finding[]; include?: (start: number) => boolean; observedSource?: t.File } = {},
) {
  if (result.events.some((e) => e.kind === "TransformError")) return [];
  const events = new Map(
    result.events.filter((e) => e.kind === "CompileSuccess").map((e) => [e.fnLoc.start.index, e]),
  );
  if (!events.size) return [];
  const dropped = findings
    ? findings.filter((f) => f.rule === "no-dropped-memoization")
    : analyze(file, source, result, undefined, { droppedOnly: true });
  // The source and HIR suffice to propose edits. Only map the generated
  // code if at least one function actually needs a comparison.
  function compiledFunctions() {
    const compiled = new Map<number, Fn>();
    traverse(parseCompiled(file, source, result), {
      Function(p) {
        const id = nameOf(p);
        if (id?.loc) compiled.set(id.loc.start.index, p);
        p.skip();
      },
    });
    return compiled;
  }
  let compiled: Map<number, Fn> | undefined;
  const functions: (Candidate & { observe(): Observed | undefined })[] = [];
  traverse(observedSource ?? parse(file, source), {
    Function(fn) {
      fn.skip();
      if (include && !include(fn.node.start!)) return;
      const id = nameOf(fn),
        event = events.get(fn.node.start!);
      if (!id || !event?.memoIr || !fn.get("body").isBlockStatement()) return;
      const { line, column } = fn.node.loc!.start;
      if (dropped.some((d) => d.functionLoc?.line === line && d.functionLoc.column === column))
        return;
      const st = statements(fn);
      if (!observedSource && !st.some((s) => s.movable)) return;
      const candidate = { fn, name: id.name, st, hir: event.memoIr.hir };
      functions.push({
        ...candidate,
        observe() {
          const generated = (compiled ??= compiledFunctions()).get(id.start!);
          if (!generated || nameOf(generated)?.name !== id.name) return;
          const renderCalls = new Map<number, string[]>();
          try {
            const rows = inspect(fn, generated, event, {
              intrinsicJsx: true,
              expressions: true,
              renderCalls,
              includeCovered: true,
              includeCode: false,
            }).filter((r) => r.guardId !== null);
            return { ...candidate, rows, renderCalls };
          } catch (error) {
            if (error instanceof InspectionError) return;
            throw error;
          }
        },
      });
    },
  });
  return functions;
}

// Expand through cache tests first, then through uncached declarations.
// Props, state and hook results are leaves.
export function conditions({ st, rows, renderCalls }: Observed, paths = false) {
  const stable = new Set<string>(),
    edges = new Map<string, Iterable<string>>();
  for (const s of st) {
    if (!s.hook) {
      for (const name of s.names) edges.set(name, s.reads);
    } else
      for (const { id, init } of s.declarations) {
        if (!t.isCallExpression(init)) continue;
        const { callee } = init;
        const h = t.isIdentifier(callee)
          ? callee.name
          : t.isMemberExpression(callee) && t.isIdentifier(callee.property)
            ? callee.property.name
            : "";
        if (
          /^use(State|Reducer|Transition|ActionState|Optimistic)$/.test(h) &&
          t.isArrayPattern(id) &&
          t.isIdentifier(id.elements[1])
        )
          stable.add(id.elements[1].name);
        if (h === "useRef" && t.isIdentifier(id)) stable.add(id.name);
      }
  }
  const bindings = new Map(
    st.flatMap((s) =>
      Object.values(t.getOuterBindingIdentifiers(s.node)).map((id) => [id.start, id.name]),
    ),
  );
  for (const r of rows) if (bindings.get(r.start) === r.name) edges.set(r.name, r.deps);
  const sites: (Row | { start: number; deps: string[]; unit: "call"; guardId: null })[] = [...rows];
  for (const [start, deps] of renderCalls) sites.push({ start, deps, unit: "call", guardId: null });
  return sites.map((r) => {
    const roots = new Set<string>(),
      seen = new Set<string>();
    function expand(ref: string) {
      const name = ref.split(/[?.\[]/, 1)[0];
      if (stable.has(name)) return;
      if (paths && !edges.has(name)) {
        roots.add(ref);
        return;
      }
      if (seen.has(name)) return;
      seen.add(name);
      if (edges.has(name)) for (const dep of edges.get(name)!) expand(dep);
      else roots.add(name);
    }
    r.deps.forEach(expand);
    return { ...r, roots };
  });
}

// Produce both the exact Oxlint edit and the source used to verify it.
// Match sites by original offset, including repeated JSX and renamed bindings.
export function rewrite(source: string, plans: Plan[]) {
  let text = "",
    cursor = 0;
  const offsets: [number, number | null][] = [];
  const edits = new Map<Plan, Edit>();
  function append(from: number, to: number) {
    offsets.push([text.length, from]);
    text += source.slice(from, to);
  }
  for (const plan of plans) {
    const { before, order, cuts } = plan;
    let first: Statement | undefined;
    let at = 0;
    for (const [i, s] of order.entries()) {
      const slot = before.st[i];
      if (s === slot && !cuts.has(s)) continue;
      append(cursor, slot.leading);
      if (!first) {
        first = slot;
        at = text.length;
      }
      cursor = slot.trailing;
      append(s.leading, s.start);
      const cut = cuts.get(s);
      if (cut) {
        for (const [start, from] of cut.offsets) offsets.push([text.length + start, from]);
        text += cut.replacement;
      } else {
        append(s.start, s.end);
        // A different statement may now follow on the same line, or
        // start with a token that continues this initializer.
        if (t.isVariableDeclaration(s.node) && !text.endsWith(";")) text += ";";
      }
      append(s.end, s.trailing);
      if (
        s.node.trailingComments?.some((c) => c.type === "CommentLine" && c.end === s.trailing) &&
        !/^[ \t]*[\r\n]/.test(source.slice(cursor))
      )
        text += source.includes("\r\n") ? "\r\n" : "\n";
    }
    if (first)
      edits.set(plan, {
        range: [first.leading, cursor],
        text: text.slice(at),
        loc: first.loc.start,
      });
  }
  append(cursor, source.length);
  function original(pos: number) {
    const [at, from] = offsets.findLast(([at]) => at <= pos)!;
    return from === null ? null : pos - at + from;
  }
  return { text, original, edits };
}

interface Reduction {
  line: number;
  name: string;
  before: number;
  after: number;
}

function compare(
  { before, cuts }: Plan,
  after: Observed | undefined,
  original: (pos: number) => number | null,
) {
  if (!after) return;
  const bindings = [...cuts.values()].flatMap((c) => c.bindings);
  for (const { raw } of bindings) {
    if (!after.rows.some((r) => r.unit === "value" && r.name === raw)) return;
  }
  const key = (r: { unit: string }, pos: number | null) => r.unit + ":" + pos;
  const next = new Map(conditions(after).map((r) => [key(r, original(r.start)), r]));
  const changes: (Reduction & { removed: string[] })[] = [],
    direct: (Reduction & { inputs: string[] })[] = [],
    widerComparisons: Reduction[] = [];
  const boundary = new Set(bindings.map((b) => b.name));
  const initializers = new Map(
    before.st.flatMap((s) => s.declarations.map((d) => [d.id.start, d.init])),
  );
  // Destructured bindings can appear twice for one guard (the
  // declaration and the assignment of the cached result).
  const seen = new Set<string>();
  for (const r of conditions(before)) {
    const site = key(r, r.start) + ":" + r.guardId;
    if (seen.has(site)) continue;
    seen.add(site);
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
    for (const root of n.roots) if (!r.roots.has(root)) return;
    if (r.unit === "call" || n.unit === "call") continue;
    // Keep the root-set veto, even for a narrower inner guard. Record
    // actual comparisons separately: a primitive can compare equal even
    // when its producer ran, and a cached callback can keep its identity.
    if (
      (r.unit === "function" || r.unit === "value") &&
      n.comparisonCount < r.comparisonCount &&
      n.inputs.length === n.comparisonCount &&
      n.inputs.every((v) => typeof v === "string")
    ) {
      direct.push({
        line: r.line,
        name: r.name,
        before: r.comparisonCount,
        after: n.comparisonCount,
        inputs: n.inputs,
      });
    }
    if ((r.unit === "function" || r.unit === "value") && n.comparisonCount > r.comparisonCount)
      widerComparisons.push({
        line: r.line,
        name: r.name,
        before: r.comparisonCount,
        after: n.comparisonCount,
      });
    if (n.roots.size < r.roots.size)
      changes.push({
        line: r.line,
        name: r.name,
        before: r.roots.size,
        after: n.roots.size,
        removed: [...r.roots].filter((root) => !n.roots.has(root)),
      });
  }
  // Follow reduced guards that compare an already separated value.
  for (const name of boundary) {
    for (const c of direct) if (c.inputs.includes(name)) boundary.add(c.name);
  }
  const comparisons = direct.filter((c) => c.inputs.some((n) => boundary.has(n)));
  if (changes.length || comparisons.length) return { changes, comparisons, widerComparisons };
}

type Evidence = NonNullable<ReturnType<typeof compare>>;

// A range ends where the original and proposed prefixes contain the same
// statements. Each range can be restored without touching another one.
function* movedRanges(order: Statement[]) {
  for (let i = 0; i < order.length;) {
    if (order[i].index === i) {
      i++;
      continue;
    }
    const from = i;
    let end = order[i].index;
    while (i <= end) end = Math.max(end, order[i++].index);
    yield [from, i] as const;
  }
}

function suggestion({ before, order, cuts }: Plan, evidence: Evidence, fix: Edit) {
  const describe = (s: Statement) => "L" + s.loc.start.line + " " + s.names.join(", ");
  const moves = Array.from(movedRanges(order), ([from, to]) => ({
    before: before.st.slice(from, to).map(describe),
    after: order.slice(from, to).map(describe),
  }));
  const conversions = Array.from(cuts, ([s, { replacement }]) => ({
    line: s.loc.start.line,
    replacement,
  }));
  return { name: before.name, moves, conversions, fix, ...evidence };
}

function proposals(
  file: string,
  source: string,
  before: Candidate,
  orderOnly: boolean,
): Proposal[] {
  const { st, hir } = before;
  const g = graph(st, hir);
  if (!g.ranges.length) return [];
  const plans: Proposal[] = [];
  if (!orderOnly) {
    const { order, captures } = delayClosures(st, g);
    const captured = primitiveCuts(file, source, before, captures);
    if (captured.size) plans.push({ order, cuts: captured });
    const cuts = primitiveCuts(
      file,
      source,
      before,
      new Set(g.mutations.filter(({ a, name }) => a.names.includes(name)).map((m) => m.name)),
    );
    if (cuts.size) plans.push({ order: schedule(st, g, cuts), cuts });
  }
  const order = schedule(st, g);
  if (order.some((s, i) => s !== st[i])) plans.push({ order, cuts: new Map() });
  return plans;
}

export type ScopeSuggestion = ReturnType<typeof suggestion>;

// Only undo inversions. Neither sorting a contiguous slice by source
// position nor moving a statement back across inverted neighbours can
// reverse a dependency or read/write order shared by both versions.
function* restorations(order: Statement[]) {
  const ranges = [...movedRanges(order)];
  const byIndex = (a: Statement, b: Statement) => a.index - b.index;
  if (ranges.length > 1) {
    for (const [from, to] of ranges)
      yield order.toSpliced(from, to - from, ...order.slice(from, to).sort(byIndex));
  }

  for (const [from, to] of ranges) {
    if (to - from === 2) continue;
    const splits = [];
    let crossings = 0;
    for (let i = from + 1; i < to; i++) {
      // After sorting each side, only pairs crossing the split remain
      // inverted. Each prefix item contributes its displacement to the sum.
      crossings += order[i - 1].index - (i - 1);
      if (order[i - 1].index > order[i].index) splits.push({ i, crossings });
    }
    // One split can explain the entire gain. Try the smallest diffs first.
    if (splits.length > 1) {
      for (const { i } of splits.sort((a, b) => a.crossings - b.crossings))
        yield order.toSpliced(
          from,
          to - from,
          ...order.slice(from, i).sort(byIndex),
          ...order.slice(i, to).sort(byIndex),
        );
    }
    for (const { i } of splits) {
      let left = i - 1,
        right = i;
      while (left > from && order[left - 1].index > order[i].index) left--;
      while (right + 1 < to && order[right + 1].index < order[i - 1].index) right++;
      if (left < i - 1) yield move(order, i, left);
      if (right > i) yield move(order, i - 1, right);
      yield move(order, i, i - 1);
    }
  }
}

function move(order: Statement[], from: number, to: number) {
  const candidate = order.toSpliced(from, 1);
  candidate.splice(to, 0, order[from]);
  return candidate;
}

// Retry from the smaller permutation on success. Remember failed orders
// because several ways of undoing moves can lead to the same source.
function* smallerPlans(plan: Plan, seen: Set<string>) {
  const key = (order: Statement[]) => order.map((s) => s.index).join(",");
  const original = key(plan.before.st);
  if (!seen.has(original)) {
    seen.add(original);
    if (plan.cuts.size) yield { ...plan, order: plan.before.st };
  }
  for (const order of restorations(plan.order)) {
    const id = key(order);
    if (seen.has(id)) continue;
    seen.add(id);
    yield { ...plan, order };
  }
}

function preserves(previous: Evidence, next: Evidence) {
  const covers = (a: Reduction, b: Reduction) =>
    a.line === b.line && a.name === b.name && a.after <= b.after;
  return (
    previous.changes.every((b) =>
      next.changes.some((a) => covers(a, b) && b.removed.every((r) => a.removed.includes(r))),
    ) &&
    previous.comparisons.every((b) => next.comparisons.some((a) => covers(a, b))) &&
    next.widerComparisons.every((a) => previous.widerComparisons.some((b) => covers(a, b)))
  );
}

// Each function advances independently. A successful omission becomes
// the baseline for its next trial, even if a neighbour failed its trial.
function* minimize(source: string, plan: Plan, hasMoves: boolean): Generator<Plan, void, boolean> {
  const cuts = new Map(plan.cuts);
  for (const [s, { bindings }] of plan.cuts) {
    for (const binding of bindings) {
      if (!hasMoves && cuts.size === 1 && cuts.get(s)!.bindings.length === 1) break;
      const current = cuts.get(s)!;
      const rest = current.bindings.filter((b) => b !== binding);
      if (rest.length) cuts.set(s, replacement(source, s, rest));
      else cuts.delete(s);
      if (!(yield { ...plan, cuts })) cuts.set(s, current);
    }
  }
  if (!hasMoves) return;
  const seen = new Set<string>();
  let best = { ...plan, cuts };
  for (;;) {
    let improved = false;
    for (const trial of smallerPlans(best, seen)) {
      if (yield trial) {
        best = trial;
        improved = true;
        break;
      }
    }
    if (!improved) return;
  }
}

export function check(
  file: string,
  source: string,
  {
    orderOnly = false,
    compilation,
    findings,
  }: {
    orderOnly?: boolean;
    compilation?: Compilation;
    findings?: Finding[];
  } = {},
) {
  const compile = (text: string) => compileSource(file, text, { sourcemap: true, memoIr: true });
  const batches: Plan[][] = [];
  for (const candidate of candidates(file, source, compilation ?? compile(source), { findings })) {
    const plans = proposals(file, source, candidate, orderOnly);
    if (!plans.length) continue;
    const before = candidate.observe();
    if (!before) continue;
    for (const [i, plan] of plans.entries()) (batches[i] ??= []).push({ ...plan, before });
  }
  let compiles = 1;
  function verify(plans: Plan[]) {
    const { text, original, edits } = rewrite(source, plans);
    compiles++;
    // Preserve the full module context for the Compiler. Only the edited
    // functions need statement analysis and cache comparisons afterwards.
    const starts = new Set(plans.map((p) => p.before.fn.node.start!));
    const changed = candidates(file, text, compile(text), {
      include: (start) => starts.has(original(start)!),
    });
    const after = new Map(changed.map((f) => [original(f.fn.node.start!), f]));
    const verified = [];
    for (const plan of plans) {
      const evidence = compare(plan, after.get(plan.before.fn.node.start!)?.observe(), original);
      if (evidence) verified.push({ plan, report: suggestion(plan, evidence, edits.get(plan)!) });
    }
    return verified;
  }
  // Batch independent functions and only try fallback strategies for
  // functions whose preferred proposal was rejected.
  const accepted = new Map<Observed, ScopeSuggestion>();
  for (const batch of batches) {
    const plans = batch.filter((p) => !accepted.has(p.before));
    if (!plans.length) break;
    const pending = new Map<Observed, ReturnType<typeof minimize>>();
    for (const { plan, report } of verify(plans)) {
      accepted.set(plan.before, report);
      pending.set(plan.before, minimize(source, plan, report.moves.length > 0));
    }
    // Try one smaller edit per function in the same compiler invocation.
    const improved = new Set<Observed>();
    while (pending.size) {
      const trials: Plan[] = [];
      for (const [before, options] of pending) {
        const next = options.next(improved.has(before));
        if (next.done) pending.delete(before);
        else trials.push(next.value);
      }
      if (!trials.length) break;
      improved.clear();
      for (const { plan, report } of verify(trials)) {
        if (!preserves(accepted.get(plan.before)!, report)) continue;
        accepted.set(plan.before, report);
        improved.add(plan.before);
      }
    }
  }
  return { reports: [...accepted.values()], compiles, candidates: batches.flat().length };
}
