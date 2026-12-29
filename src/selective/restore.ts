import { hookName } from "../ast.js";
import { types as t } from "@babel/core";
import { candidates, conditions, rewrite, type Observed } from "../memo-scope/check.js";
import type { Fn, Statement } from "../memo-scope/graph.js";
import type { Compilation } from "../compile.js";
import type { Finding } from "../memo-lint/memo-lint.js";
import { reactImport, type Edit } from "./edits.js";

function hookReference(fn: Fn, hook: string, source: string) {
  const program = fn.scope.getProgramParent();
  for (const binding of Object.values(program.bindings)) {
    const local = binding.identifier.name;
    if (fn.scope.getBinding(local) !== binding) continue;
    const name = reactImport(binding.path);
    if (name === hook && /^use[A-Z]/.test(local)) return { ref: local, edits: [] };
    if (name === "*") return { ref: local + "." + hook, edits: [] };
  }
  if (fn.scope.hasBinding(hook) || program.hasGlobal(hook)) return;
  const body = program.path.node;
  if (!t.isProgram(body)) return;
  for (const decl of body.body) {
    if (!t.isImportDeclaration(decl) || decl.importKind === "type" || decl.source.value !== "react")
      continue;
    const first = decl.specifiers.find((s) => t.isImportSpecifier(s));
    if (first)
      return { ref: hook, edits: [{ start: first.start!, end: first.start!, text: hook + ", " }] };
  }
  const start = body.body[0].start!;
  return {
    ref: hook,
    edits: [
      {
        start,
        end: start,
        text: "import { " + hook + ' } from "react";' + (source.includes("\r\n") ? "\r\n" : "\n"),
      },
    ],
  };
}

// An alias such as `import { useData as load }` can evade the
// statement graph's name check. Do not reorder it or put it in a factory.
function hiddenHooks({ fn, st }: Observed) {
  const unsafe = new Set<Statement>();
  fn.traverse({
    Function(p) {
      p.skip();
    },
    CallExpression(p) {
      const c = p.node.callee;
      const binding = t.isIdentifier(c) && p.scope.getBinding(c.name);
      const imported = binding && binding.path.isImportSpecifier() && binding.path.node.imported;
      const key = t.isMemberExpression(c) && c.computed && c.property;
      if (
        !(imported && t.isIdentifier(imported) && hookName(imported.name)) &&
        !(key && t.isStringLiteral(key) && hookName(key.value))
      )
        return;
      const stmt = st.find((s) => s.start <= p.node.start! && p.node.end! <= s.end);
      if (stmt && !stmt.hook) unsafe.add(stmt);
    },
  });
  return unsafe;
}

// Only wrap unconditional, single const initializers. A dependency array
// reads every entry eagerly, even for a callback that runs much later.
function wrap(source: string, { fn, st }: Observed, target: Statement) {
  if (
    !target.movable ||
    target.declarations.length !== 1 ||
    st
      .slice(0, target.index)
      .some(
        (s) =>
          !t.isVariableDeclaration(s.node) &&
          !t.isExpressionStatement(s.node) &&
          !t.isFunctionDeclaration(s.node),
      )
  )
    return;
  const { init, id } = target.declarations[0];
  if (
    !init ||
    t.isNewExpression(init) ||
    (!t.isIdentifier(id) && !t.isObjectPattern(id) && !t.isArrayPattern(id))
  )
    return;
  for (const name of target.names) {
    const binding = fn.scope.getBinding(name);
    if (!binding || binding.referencePaths.some((p) => p.node.start! < target.end)) return;
  }
  for (const name of target.reads) {
    const b = fn.scope.getBinding(name);
    if (!b?.constant || b.identifier.start! >= target.start) return;
  }
  const hook = t.isFunction(init) ? "useCallback" : "useMemo";
  const use = hookReference(fn, hook, source);
  if (!use) return;
  const deps = "[" + [...target.reads].join(", ") + "]";
  const original = source.slice(init.start!, init.end!);
  const callback = hook === "useMemo" ? "() => (" + original + ")" : original;
  const text = use.ref + "(" + callback + ", " + deps + ")";
  return {
    edits: [...use.edits, { start: init.start!, end: init.end!, text }],
    label: " を " + use.ref + "(…, " + deps + ") で包んでください。",
  };
}

// Delay a contiguous run of declarations past independent hooks. Never
// exchange two hooks, cross control flow, or move a hook's inputs with it.
function* moves(source: string, before: Observed, target: Statement, unsafe: Set<Statement>) {
  const { st } = before;
  let end = target.index;
  while (st[end]?.movable) end++;
  if (!st[end]?.hook) return;
  const needed = new Set(target.reads);
  for (let start = target.index; start >= 0 && st[start].movable; start--) {
    if (start !== target.index && !st[start].names.some((n) => needed.has(n))) continue;
    for (const read of st[start].reads) needed.add(read);
    const group = st.slice(start, end);
    if (group.some((s) => unsafe.has(s) || !t.isVariableDeclaration(s.node))) break;
    const moved = new Set(group.flatMap((s) => s.names));
    // A hook might invoke an earlier closure capturing one of these values.
    if (st.slice(0, start).some((s) => [...s.reads].some((n) => moved.has(n)))) continue;
    for (let i = end; i < st.length; i++) {
      const s = st[i];
      if (
        !s.hook ||
        !t.isVariableDeclaration(s.node) ||
        s.node.kind !== "const" ||
        [...s.reads].some((n) => moved.has(n))
      )
        break;
      const order = [...st.slice(0, start), ...st.slice(end, i + 1), ...group, ...st.slice(i + 1)];
      const plan = { before, order, cuts: new Map() };
      const fix = rewrite(source, [plan]).edits.get(plan)!;
      yield {
        edits: [{ start: fix.range[0], end: fix.range[1], text: fix.text }],
        label:
          " の宣言を " +
          s.names.join("、") +
          " の後に移してください。" +
          (moved.size > target.names.length
            ? "一緒に移す宣言は " +
              [...moved].filter((n) => !target.names.includes(n)).join("、") +
              " です。"
            : ""),
      };
    }
  }
}

export function observe(file: string, source: string, compilation: Compilation, start: number) {
  return candidates(file, source, compilation, {
    findings: [],
    include: (i) => i === start,
    selective: true,
  })[0]?.observe();
}

// Track the same top-level bindings even if the generated guard IDs,
// statement order, source offsets or value/function classification change.
export function guards(observation: Observed) {
  const bindings = new Map(
    observation.st.flatMap((s) =>
      Object.values(t.getOuterBindingIdentifiers(s.node)).map((id) => [id.start, id.name] as const),
    ),
  );
  return new Map(
    conditions(observation, true).flatMap((r) =>
      r.unit !== "call" && bindings.get(r.start) === r.name ? [[r.name, r] as const] : [],
    ),
  );
}

export function proposals(source: string, before: Observed, finding: Finding) {
  const name = finding.facts?.value?.name;
  const target = before.st.find((s) => name && s.names.includes(name));
  if (!target || !name || !target.movable) return;
  const unsafe = hiddenHooks(before);
  if (unsafe.has(target)) return;
  const options = [...moves(source, before, target, unsafe)];
  const memo = wrap(source, before, target);
  if (memo) options.push(memo);
  return { name, options };
}

type Guards = ReturnType<typeof guards>;
export function preserves(old: Guards, next: Guards) {
  for (const [name, row] of old) {
    const other = next.get(name);
    if (!other || [...other.roots].some((root) => !row.roots.has(root))) return false;
  }
  return true;
}

// Compare only sites restored by both alternatives. A sibling still
// dropped by one of them will be reconsidered on the next iteration.
// Equal root sets can hide a split guard comparing a derived value.
export function noWider(a: Guards, b: Guards, name: string) {
  let strict = false;
  for (const [key, row] of a) {
    const other = b.get(key);
    if (!other) continue;
    if ([...row.roots].some((root) => !other.roots.has(root))) return false;
    if (row.roots.size < other.roots.size) strict = true;
  }
  if (strict) return true;
  return a.get(name)!.deps.every((dep) => b.get(name)!.deps.includes(dep));
}
