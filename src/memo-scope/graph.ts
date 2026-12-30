import { types as t } from "@babel/core";
import { hookName } from "../ast.js";
import { mutationLinks } from "../memo-lint/detector.js";
import { reviveFunction } from "../memo-lint/replay.js";

import type { NodePath } from "@babel/traverse";
import type { Position } from "../compile.js";
import type { MemoIR } from "../memo-lint/ir.js";
import type { Cuts } from "./primitive.js";

export type Fn = NodePath<t.Function>;
export type Statement = ReturnType<typeof statements>[number];
type Mutation = { a: Statement; b: Statement; name: string; end: number };
type Graph = ReturnType<typeof graph>;

export function statements(fn: Fn) {
  const body = fn.get("body");
  if (!body.isBlockStatement()) return [];
  const paths = body.get("body");
  return paths.map((path, index) => {
    const reads = new Set<string>();
    let hook = false;
    let writes = false;
    path.traverse({
      ReferencedIdentifier(p) {
        if (p.scope.getBinding(p.node.name)?.scope === fn.scope) reads.add(p.node.name);
      },
      // A write to a mutable local may have no mutation edge in the
      // Compiler graph (for example, an increment inside an argument).
      AssignmentExpression(p) {
        if (p.getFunctionParent() === fn) writes = true;
      },
      UpdateExpression(p) {
        if (p.getFunctionParent() === fn) writes = true;
      },
      UnaryExpression(p) {
        if (p.node.operator === "delete" && p.getFunctionParent() === fn) writes = true;
      },
      CallExpression(p) {
        if (p.getFunctionParent() !== fn) return;
        const { callee } = p.node;
        if (
          hookName(
            t.isIdentifier(callee)
              ? callee.name
              : t.isMemberExpression(callee) && t.isIdentifier(callee.property)
                ? callee.property.name
                : undefined,
          )
        )
          hook = true;
      },
    });
    const { node } = path;
    const names = Object.keys(t.getOuterBindingIdentifiers(node));
    for (const name of names) reads.delete(name);
    const movable =
      !hook &&
      !writes &&
      (path.isVariableDeclaration({ kind: "const" }) || path.isFunctionDeclaration());
    // Babel attaches gap comments to both neighbours. End-of-line
    // comments belong to the preceding statement, own lines to the next.
    const previous = paths[index - 1]?.node.loc?.end.line ?? body.node.loc!.start.line;
    const leading =
      node.leadingComments?.find((c) => c.loc!.start.line > previous)?.start ?? node.start!;
    const trailing =
      node.trailingComments?.filter((c) => c.loc!.start.line === node.loc!.end.line).at(-1)?.end ??
      node.end!;
    const declarations = t.isVariableDeclaration(node) ? node.declarations : [];
    return {
      index,
      node,
      declarations,
      reads,
      hook,
      writes,
      names,
      movable,
      leading,
      trailing,
      start: node.start!,
      end: node.end!,
      loc: node.loc!,
    };
  });
}

// HIR locations refer to the source, including for hoisted instructions.
// Use columns too: several declarations can share a line.
function containing(st: Statement[], pos: Position | undefined) {
  if (!pos) return;
  const before = (a: Position) =>
    a.line < pos.line || (a.line === pos.line && a.column <= pos.column);
  let lo = 0,
    hi = st.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (before(st[mid].loc.start)) lo = mid + 1;
    else hi = mid;
  }
  if (lo && !before(st[lo - 1].loc.end)) return st[lo - 1];
}

export function graph(st: Statement[], hir: MemoIR["hir"]) {
  const mutations: Mutation[] = [];
  for (const { name, from, to, end } of mutationLinks(reviveFunction(hir))) {
    const a = containing(st, from),
      b = containing(st, to);
    if (a && b && a !== b)
      mutations.push({ a, b, name: a.names.length === 1 ? a.names[0] : name, end });
  }
  const ranges: [number, number][] = [];
  const instructions = new Map<number, Statement | undefined>();
  for (const block of hir.blocks)
    for (const i of block.instructions) instructions.set(i.id, containing(st, i.loc?.start));
  for (const { terminal } of hir.blocks) {
    if (terminal.kind !== "scope" || !terminal.scope) continue;
    const { start, end } = terminal.scope.range;
    let first = Infinity,
      last = -1;
    for (let id = start; id < end; id++) {
      const s = instructions.get(id);
      if (s) {
        first = Math.min(first, s.index);
        last = Math.max(last, s.index);
      }
    }
    if (first < last) ranges.push([first, last]);
  }
  // Keep reads on their original side of a possible write, including
  // reads through aliases. A smaller cache does not prove the same result.
  const users = new Map<string, Statement[]>();
  for (const s of st)
    for (const name of s.reads) {
      const list = users.get(name) ?? [];
      list.push(s);
      users.set(name, list);
    }
  const precedes = new Map<Statement, Set<Statement>>(st.map((s) => [s, new Set()]));
  for (const { a, b, name } of mutations) {
    if (!b.movable) continue;
    const affected = new Set(users.get(name));
    for (const reader of affected) {
      if (reader === b || reader === a) continue;
      if (reader.index < b.index) precedes.get(b)!.add(reader);
      else precedes.get(reader)!.add(b);
      for (const alias of reader.names)
        for (const next of users.get(alias) ?? []) affected.add(next);
    }
  }
  return { mutations, ranges, precedes };
}

// Tarjan on prerequisite edges emits components in dependency order.
function components(nodes: Statement[], deps: Map<Statement, Set<Statement> | Statement[]>) {
  const seen = new Map<Statement, number>(),
    low = new Map<Statement, number>(),
    stack: Statement[] = [],
    pending = new Set<Statement>(),
    groups: Statement[][] = [];
  function visit(v: Statement) {
    if (seen.has(v)) return;
    seen.set(v, seen.size);
    low.set(v, seen.get(v)!);
    stack.push(v);
    pending.add(v);
    for (const w of deps.get(v)!) {
      if (!seen.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (pending.has(w)) low.set(v, Math.min(low.get(v)!, seen.get(w)!));
    }
    if (low.get(v)! === seen.get(v)!) {
      const group = [];
      while (pending.has(v)) {
        const w = stack.pop()!;
        pending.delete(w);
        group.push(w);
      }
      groups.push(group.sort((a, b) => a.index - b.index));
    }
  }
  nodes.forEach(visit);
  return groups;
}

function order(nodes: Statement[], mutations: Mutation[], precedes: Graph["precedes"]) {
  const owner = new Map(nodes.flatMap((s) => s.names.map((n) => [n, s] as const)));
  const reads = new Map(
    nodes.map((s) => [
      s,
      new Set([...s.reads].map((n) => owner.get(n)).filter((d) => d !== undefined)),
    ]),
  );
  for (const s of nodes)
    for (const earlier of precedes.get(s)!) if (reads.has(earlier)) reads.get(s)!.add(earlier);
  const deps = new Map(nodes.map((s) => [s, new Set(reads.get(s)!)]));
  // Pin the end of the interval at a control-flow boundary. A mutation
  // beyond it keeps the producer at this end, without crossing the boundary.
  const last = nodes.at(-1)!;
  if (!last.movable) for (const s of nodes) if (s !== last) deps.get(last)!.add(s);
  const until = new Map<Statement, number>();
  for (const { a, b, end } of mutations) {
    if (!deps.has(a) || b.index < a.index) continue;
    const use = deps.has(b) ? b : last;
    if (!use.movable) until.set(a, Math.max(end, until.get(a) ?? 0));
    deps.get(a)!.add(use);
    deps.get(use)!.add(a);
  }
  // A path out of a mutation group and back forms a cycle, so all its
  // intermediate computations must stay in that group as well.
  const groups = components(nodes, deps);
  const result: Statement[] = [];
  for (const group of groups) {
    // Several independent lifetimes may end in the same return. Start
    // the longest first so the shorter ones can nest rather than overlap.
    // Keep dependencies of a fixed branch close to that branch.
    const rank = (s: Statement) =>
      reads.get(last)!.has(s) && !last.movable && last.node.type !== "ReturnStatement"
        ? 0
        : (until.get(s) ?? 0);
    group.sort((a, b) => rank(b) - rank(a));
    const inside = new Set(group);
    const local = new Map(group.map((s) => [s, [...reads.get(s)!].filter((d) => inside.has(d))]));
    for (const cycle of components(group, local)) result.push(...cycle);
  }
  return !last.movable && result.at(-1) !== last ? nodes : result;
}

export function schedule(
  st: Statement[],
  { mutations, ranges, precedes }: Graph,
  cuts: Cuts = new Map(),
) {
  // Cutting one destructured binding must not unlink its siblings.
  const remaining = mutations.filter(
    ({ a, name }) => !cuts.get(a)?.bindings.some((binding) => binding.name === name),
  );
  const out = st.slice();
  // Limit movement to overlapping Compiler scopes. Split on fixed statements.
  const intervals: [number, number][] = [];
  for (const [a, b] of ranges.toSorted(([a], [b]) => a - b)) {
    const prev = intervals.at(-1);
    if (prev && a <= prev[1]) prev[1] = Math.max(prev[1], b);
    else intervals.push([a, b]);
  }
  for (const [a, b] of intervals) {
    let start = a;
    for (let i = a; i <= b; i++) {
      if (st[i].movable && i < b) continue;
      const nodes = st.slice(start, i + 1);
      if (nodes.length > 1) out.splice(start, nodes.length, ...order(nodes, remaining, precedes));
      start = i + 1;
    }
  }
  return out;
}

// A closure can extend a scope back across a value declared later, even
// when it only reads the value and no mutation effect points to it.
// Delay the affected run and its callers until the captures are available.
export function delayClosures(st: Statement[], { ranges }: Graph) {
  const owner = new Map(st.flatMap((s) => s.names.map((n) => [n, s] as const)));
  const isClosure = (s: Statement) =>
    s.movable &&
    (t.isFunctionDeclaration(s.node) ||
      (s.declarations?.length === 1 && t.isFunction(s.declarations[0].init)));
  const lastRead = (s: Statement) =>
    Math.max(-1, ...[...s.reads].map((n) => owner.get(n)?.index ?? -1));
  const order = st.slice(),
    captures = new Set<string>();
  for (let i = 0; i < st.length; i++) {
    if (!isClosure(st[i])) continue;
    let end = i;
    while (end < st.length && isClosure(st[end])) end++;
    while (i < end && lastRead(st[i]) < end) i++;
    if (i === end) continue;
    const group = st.slice(i, end);
    const last = Math.max(...group.map(lastRead));
    const range = ranges.find(([a, b]) => a <= i && last <= b);
    if (!range) continue;
    const between = st.slice(end, last + 1);
    const moved = new Set(group);
    if (between.some((s) => !s.movable || [...s.reads].some((n) => moved.has(owner.get(n)!))))
      continue;
    order.splice(i, last - i + 1, ...between, ...group);
    for (const s of group)
      for (const name of s.reads) {
        const producer = owner.get(name);
        if (producer && producer.index >= range[0] && !moved.has(producer)) captures.add(name);
      }
    i = last;
  }
  return { order, captures };
}
