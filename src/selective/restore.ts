import type { Binding, NodePath } from "@babel/traverse";
import { hookName } from "../ast.js";
import { types as t } from "@babel/core";
import { candidates, conditions, rewrite, type Observed } from "../memo-scope/check.js";
import type { Fn, Statement } from "../memo-scope/graph.js";
import type { Compilation } from "../compile.js";
import type { Finding } from "../memo-lint/memo-lint.js";
import type { Project } from "../project.js";
import { extract } from "./extract.js";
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

interface Option {
  edits: Edit[];
  label: string;
  hook?: string;
  fields?: Map<string, string>;
}

// Caching a builder's initial value would reuse the previous render's
// accumulated contents. Follow local aliases, including property accesses.
function mutated(binding: Binding, seen = new Set<Binding>()): boolean {
  if (seen.has(binding)) return false;
  seen.add(binding);
  return binding.referencePaths.some((ref) => {
    let value = ref;
    for (;;) {
      const p = value.parentPath;
      if (!p) return false;
      if (p.isVariableDeclarator() && p.node.init === value.node && t.isIdentifier(p.node.id)) {
        const alias = p.scope.getBinding(p.node.id.name);
        return !!alias && mutated(alias, seen);
      }
      if (
        (p.isMemberExpression() || p.isOptionalMemberExpression()) &&
        p.node.object === value.node
      ) {
        const key = p.node.property;
        const method =
          !p.node.computed && t.isIdentifier(key)
            ? key.name
            : t.isStringLiteral(key)
              ? key.value
              : "";
        if (
          (p.parentPath.isCallExpression() || p.parentPath.isOptionalCallExpression()) &&
          p.parentPath.node.callee === p.node &&
          /^(push|pop|shift|unshift|sort|reverse|splice|fill|copyWithin|add|delete|set|clear)$/.test(
            method,
          )
        )
          return true;
      } else if (
        !p.isTSAsExpression() &&
        !p.isTSNonNullExpression() &&
        !p.isTSSatisfiesExpression()
      ) {
        return (
          p.isAssignmentExpression({ left: value.node }) ||
          p.isUpdateExpression() ||
          p.isUnaryExpression({ operator: "delete" })
        );
      }
      value = p;
    }
  });
}

// Only wrap unconditional, single const initializers. Both hook arguments
// and dependency arrays read inputs eagerly, even for a deferred callback.
function wrap(
  file: string,
  source: string,
  { fn, name: owner }: Observed,
  target: Statement,
  mode: Project["manualMemoization"],
): Option | undefined {
  if (!target.movable || target.declarations.length !== 1) return;
  // A completed loop before the declaration is harmless. Only a return
  // from this function can bypass an otherwise top-level hook.
  let earlyReturn = false;
  fn.traverse({
    Function(p) {
      p.skip();
    },
    ReturnStatement(p) {
      if (p.node.start! < target.start) earlyReturn = true;
    },
  });
  if (earlyReturn) return;
  const { init, id } = target.declarations[0];
  if (
    !init ||
    t.isNewExpression(init) ||
    (!t.isIdentifier(id) && !t.isObjectPattern(id) && !t.isArrayPattern(id))
  )
    return;
  for (const name of target.names) {
    const binding = fn.scope.getBinding(name);
    if (
      !binding ||
      mutated(binding) ||
      binding.referencePaths.some((p) => p.node.start! < target.end)
    )
      return;
  }
  for (const name of target.reads) {
    const b = fn.scope.getBinding(name);
    if (!b?.constant || b.identifier.start! >= target.start) return;
  }
  if (mode === "forbid") return extract(file, source, fn, target, owner);
  const hook = t.isFunction(init) ? "useCallback" : "useMemo";
  const use = hookReference(fn, hook, source);
  if (!use) return;
  const deps = "[" + [...target.reads].join(", ") + "]";
  const original = source.slice(init.start!, init.end!);
  const callback = hook === "useMemo" ? "() => (" + original + ")" : original;
  const text = use.ref + "(" + callback + ", " + deps + ")";
  return {
    edits: [...use.edits, { start: init.start!, end: init.end!, text }],
    label: " を " + use.ref + "(…, " + deps + ") で包みます。",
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
        s.writes ||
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
          " の後に移します。" +
          (moved.size > target.names.length
            ? "一緒に移す宣言は " +
              [...moved].filter((n) => !target.names.includes(n)).join("、") +
              " です。"
            : ""),
      };
    }
  }
}

export function observe(
  file: string,
  source: string,
  compilation: Compilation,
  start: number,
  ast: t.File,
) {
  return candidates(file, source, compilation, {
    findings: [],
    include: (i) => i === start,
    observedSource: ast,
  })[0]?.observe();
}

// A custom hook call is not itself guarded. Project the observed cache of
// its return onto the caller's declaration before expanding dependencies.
// Map projected parameters back to the property read at the call site.
export function withHookResult(
  caller: Observed,
  name: string,
  hook: Observed,
  fields?: Map<string, string>,
): Observed | undefined {
  const id = caller.fn.scope.getBinding(name)?.identifier;
  const returns = hook.rows.filter((row) => row.name === "return");
  if (!id || returns.length !== 1) return;
  const deps = returns[0].deps
    .map((dep) => dep.replace(/^[^?.\[]+/, (key) => fields?.get(key) ?? key))
    .sort();
  const names = caller.st.find((s) => s.names.includes(name))!.names;
  const projected = names.map((n) => ({
    ...returns[0],
    deps,
    name: n,
    start: caller.fn.scope.getBinding(n)!.identifier.start!,
  }));
  return { ...caller, rows: [...caller.rows, ...projected] };
}

// Track the same top-level bindings even if the generated guard IDs,
// statement order, source offsets or value/function classification change.
export function guards(observation: Observed, includeReturn = false) {
  const bindings = new Map(
    observation.st.flatMap((s) =>
      Object.values(t.getOuterBindingIdentifiers(s.node)).map((id) => [id.start, id.name] as const),
    ),
  );
  const sites = conditions(observation, true);
  const returns = sites.filter((r) => r.unit === "return");
  return new Map(
    sites.flatMap((r) =>
      (r.unit !== "call" && bindings.get(r.start) === r.name) ||
      (includeReturn && r.unit === "return" && returns.length === 1)
        ? [[r.name, r] as const]
        : [],
    ),
  );
}

// Only extract a hook evaluated first and unconditionally. For example,
// f(useData()) is allowed for an imported f, but obj.f(useData()) can
// evaluate a getter first, and a && useData() can skip the call.
function firstHook(expr: NodePath): NodePath<t.CallExpression> | undefined {
  if (expr.isOptionalCallExpression()) return firstHook(expr.get("callee") as NodePath);
  if (expr.isCallExpression()) {
    const c = expr.node.callee;
    if (t.isIdentifier(c) && hookName(c.name) && c.name !== "use") return expr;
    if (
      t.isIdentifier(c) &&
      expr.scope.getBinding(c.name)?.kind === "module" &&
      expr.node.arguments.length
    )
      return firstHook(expr.get("arguments")[0]);
    if (!t.isMemberExpression(c)) return;
    return firstHook(expr.get("callee"));
  }
  if (expr.isMemberExpression() || expr.isOptionalMemberExpression())
    return firstHook(expr.get("object") as NodePath);
  if (expr.isLogicalExpression()) return firstHook(expr.get("left"));
  if (expr.isConditionalExpression()) return firstHook(expr.get("test"));
  if (expr.isUnaryExpression({ operator: "!" }) || expr.isSpreadElement())
    return firstHook(expr.get("argument") as NodePath);
  if (expr.isArrayExpression() && expr.node.elements[0])
    return firstHook(expr.get("elements")[0] as NodePath);
}

function splitHook(
  source: string,
  { fn, st }: Observed,
  finding: Finding,
): { name: string; options: Option[] } | undefined {
  const body = fn.get("body");
  if (!body.isBlockStatement() || !finding.loc) return;
  for (const path of body.get("body")) {
    const statement = st[path.key as number];
    const { line, column } = finding.loc;
    const { start: from, end: to } = statement.loc;
    if (
      !statement.hook ||
      line < from.line ||
      line > to.line ||
      (line === from.line && column < from.column) ||
      (line === to.line && column >= to.column)
    )
      continue;
    const [decl] = statement.declarations;
    const name = path.isReturnStatement()
      ? "return"
      : t.isIdentifier(decl?.id)
        ? decl.id.name
        : undefined;
    if (!name || (finding.facts?.value?.name && finding.facts.value.name !== name)) continue;
    if (path.isReturnStatement()) {
      let other = false;
      fn.traverse({
        Function(p) {
          p.skip();
        },
        ReturnStatement(p) {
          if (p.node !== path.node) other = true;
        },
      });
      if (other) continue;
    }
    const expr = path.isReturnStatement()
      ? path.get("argument")
      : path.isVariableDeclaration({ kind: "const" }) && statement.declarations.length === 1
        ? path.get("declarations")[0].get("init")
        : undefined;
    if (!expr?.node) continue;
    const hook = firstHook(expr as NodePath);
    if (!hook || hook.node === expr.node || !t.isIdentifier(hook.node.callee)) continue;
    const callee = hook.node.callee.name;
    if (
      !finding.facts?.value?.name &&
      !finding.facts?.unit?.hooks.some(
        (h) => h.name === callee && h.line === hook.node.loc!.start.line,
      )
    )
      continue;
    const base = callee.slice(3);
    const local = base[0].toLowerCase() + base.slice(1) + "Result";
    if (!t.isValidIdentifier(local) || fn.scope.hasBinding(local) || fn.scope.hasGlobal(local))
      continue;
    const start = statement.start;
    const indent = source.slice(source.lastIndexOf("\n", start - 1), start).match(/[ \t]*$/)![0];
    const call = source.slice(hook.node.start!, hook.node.end!);
    const text =
      "const " + local + " = " + call + ";" + (source.includes("\r\n") ? "\r\n" : "\n") + indent;
    return {
      name,
      options: [
        {
          edits: [
            { start, end: start, text },
            { start: hook.node.start!, end: hook.node.end!, text: local },
          ],
          label: " の式から " + callee + " の呼び出しだけを " + local + " として取り出します。",
        },
      ],
    };
  }
}

export function proposals(
  file: string,
  source: string,
  before: Observed,
  finding: Finding,
  mode: Project["manualMemoization"],
) {
  const closure = finding.kind === "hoisted-hook-value" && finding.facts?.usedBy;
  if (closure && closure.usedBeforeDeclaration) return;
  const name = closure ? closure.name : finding.facts?.value?.name;
  const target = before.st.find((s) => name && s.names.includes(name));
  if (!target || !name || !target.movable) return splitHook(source, before, finding);
  const unsafe = hiddenHooks(before);
  if (unsafe.has(target)) return;
  const options: Option[] = [...moves(source, before, target, unsafe)];
  const memo = !closure && wrap(file, source, before, target, mode);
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
