import { traverse, types as t } from "@babel/core";
import type { NodePath } from "@babel/traverse";
import type { Context, ESTree, FixFn } from "@oxlint/plugins";
import { definition, enclosingFunction, hookName, propertyName, type Node } from "./ast.js";
import { parse } from "./inspect.js";
import type { Project } from "./project.js";
import type { expressionTypes } from "./types.js";
import type { Edit } from "./selective/edits.js";
import { verifyEffectEdit } from "./selective/plan.js";
import { hookReference, mutated } from "./selective/restore.js";

// Moving arbitrary calls from render to commit can change when they throw,
// run side effects or observe mutable state. Only copy plain data construction
// and simple projections of typed arrays. No spreads, getters or computed keys.
function construction(init: Node, typeOf: ReturnType<typeof expressionTypes>) {
  const simple = (n: Node | null) => n?.type === "Identifier" || n?.type === "Literal";
  if (init.type === "ArrowFunctionExpression") {
    const { body } = init;
    return (
      !init.params.length &&
      !init.async &&
      body.type === "CallExpression" &&
      body.callee.type === "Identifier" &&
      !hookName(body.callee.name) &&
      body.arguments.every(simple)
    );
  }
  if (init.type === "ArrayExpression") return init.elements.every(simple);
  if (init.type === "ObjectExpression")
    return init.properties.every(
      (p) => p.type === "Property" && !p.computed && p.kind === "init" && simple(p.value),
    );
  if (
    init.type !== "CallExpression" ||
    init.arguments.length !== 1 ||
    init.callee.type !== "MemberExpression" ||
    init.callee.computed
  )
    return false;
  const { object } = init.callee;
  const [fn] = init.arguments;
  if (
    object.type !== "Identifier" ||
    !["map", "filter"].includes(propertyName(init.callee) ?? "") ||
    !["Array", "ReadonlyArray"].includes(typeOf(object)?.getSymbol()?.name ?? "") ||
    fn.type !== "ArrowFunctionExpression" ||
    fn.async ||
    fn.params.length !== 1
  )
    return false;
  const [param] = fn.params;
  const value = fn.body;
  return (
    param.type === "Identifier" &&
    value.type === "MemberExpression" &&
    !value.computed &&
    value.object.type === "Identifier" &&
    value.object.name === param.name
  );
}

type Memo = "useMemo" | "useCallback";

function proposal(
  path: NodePath<t.CallExpression>,
  name: string,
  source: string,
  forbid: boolean,
  memo?: Memo,
): Edit[] | undefined {
  const fn = path.getFunctionParent();
  const binding = path.scope.getBinding(name);
  if (
    !fn ||
    binding?.scope !== fn.scope ||
    binding.kind !== "const" ||
    !binding.path.isVariableDeclarator()
  )
    return;
  const declaration = binding.path.parentPath;
  const block = fn.get("body");
  if (
    !declaration.isVariableDeclaration() ||
    declaration.node.declarations.length !== 1 ||
    declaration.parentPath !== block ||
    !block.isBlockStatement() ||
    declaration.node.end! > path.node.start!
  )
    return;
  const init = binding.path.get("init");
  const [callback, deps] = path.get("arguments");
  if (
    !init.node ||
    !(callback.isArrowFunctionExpression() || callback.isFunctionExpression()) ||
    (memo !== "useCallback" && (callback.node.async || callback.node.params.length)) ||
    !deps.isArrayExpression() ||
    !deps.node.elements.every((e) => t.isIdentifier(e))
  )
    return;
  const inputs = new Set<string>();
  let safe = true;
  init.traverse({
    ReferencedIdentifier(p) {
      const id = p.node.name;
      const b = p.scope.getBinding(id);
      if (b?.scope !== fn.scope) {
        // Parameter of the array projection.
        if (!b || !init.isAncestor(b.path)) safe = false;
        return;
      }
      if (b.kind !== "param" || !b.constant || callback.scope.getBinding(id) !== b) safe = false;
      // Rest and default parameters may themselves allocate on every render.
      // Substituting them could introduce another invalid Effect dependency.
      t.traverseFast(b.path.node, (n) => {
        if (t.isAssignmentPattern(n) || t.isRestElement(n)) safe = false;
      });
      inputs.add(id);
    },
  });
  if (!safe || !inputs.size) return;
  const inCallback = binding.referencePaths.filter((p) => callback.isAncestor(p));
  if (!inCallback.length) return;
  const references = binding.referencePaths.filter((p) => deps.isAncestor(p));
  if (references.length !== 1) return;
  const text = (node: t.Node) => source.slice(node.start!, node.end!);
  const list = [...inputs].join(", ");
  // Moving into useCallback would allocate a new value per invocation.
  if (memo === "useCallback" || binding.referencePaths.length !== inCallback.length + 1) {
    // Preserve sharing, including identity comparisons outside the Effect.
    // Never introduce a hook after a possible early return.
    if (
      forbid ||
      mutated(binding) ||
      !block.node.body
        .slice(0, block.node.body.indexOf(declaration.node))
        .every((s) => t.isVariableDeclaration(s) || t.isExpressionStatement(s))
    )
      return;
    const isCallback = init.isArrowFunctionExpression();
    const hook = hookReference(fn, isCallback ? "useCallback" : "useMemo", source);
    if (!hook) return;
    return [
      ...hook.edits,
      {
        start: init.node.start!,
        end: init.node.end!,
        text:
          hook.ref +
          "(" +
          (isCallback ? text(init.node) : "() => (" + text(init.node) + ")") +
          ", [" +
          list +
          "])",
      },
    ];
  }
  if (callback.scope.hasOwnBinding(name)) return;
  // Removing a statement between two expressions can change ASI.
  const next = declaration.getNextSibling();
  if (memo === "useMemo") {
    // Keep the evaluation order of unrelated statements and initializers.
    if (
      !next.isVariableDeclaration() ||
      next.node.declarations.length !== 1 ||
      next.node.declarations[0].init !== path.node
    )
      return;
  } else if (!path.parentPath.isExpressionStatement() || next.node !== path.parentPath.node) return;
  const existing = new Set(deps.node.elements.map((e) => (e as t.Identifier).name));
  if ([...inputs].some((id) => existing.has(id))) return;
  const body = callback.node.body;
  if (t.isBlockStatement(body) && body.directives.length) return;
  const start = declaration.node.start!,
    end = declaration.node.end!;
  const statement = text(declaration.node).replace(/;?$/, ";");
  const lineStart = source.lastIndexOf("\n", start - 1) + 1;
  const wholeLine =
    /^\s*$/.test(source.slice(lineStart, start)) && /^[ \t]*\r?\n/.test(source.slice(end));
  const nextLine = source.indexOf("\n", end) + 1;
  const edits: Edit[] = [
    { start: wholeLine ? lineStart : start, end: wholeLine ? nextLine : end, text: "" },
    { start: references[0].node.start!, end: references[0].node.end!, text: list },
  ];
  if (t.isBlockStatement(body)) {
    const pos = body.start! + 1;
    const line = source.slice(pos).match(/^\r?\n[ \t]*/)?.[0];
    edits.push({ start: pos, end: pos, text: line ? line + statement : " " + statement + " " });
  } else {
    // Replace the complete expression body including its original parentheses.
    const arrow = source.lastIndexOf("=>", body.start! - 1);
    if (arrow < callback.node.start! || arrow >= body.start!) return;
    edits.push({
      start: arrow + 2,
      end: callback.node.end!,
      text: " { " + statement + " return (" + text(body) + "); }",
    });
  }
  return edits;
}

export function effectFix(
  context: Context,
  project: Project | undefined,
  call: ESTree.CallExpression,
  dep: Node,
  typeOf: ReturnType<typeof expressionTypes>,
  memo?: Memo,
): FixFn | undefined {
  if (!project || dep.type !== "Identifier") return;
  const def = definition(context.sourceCode, dep);
  if (
    def?.type !== "Variable" ||
    def.node.id.type !== "Identifier" ||
    !def.node.init ||
    !construction(def.node.init, typeOf)
  )
    return;
  const {
    filename,
    sourceCode: { text },
  } = context;
  const fn = enclosingFunction(context.sourceCode, call);
  if (!fn) return;
  let edits: Edit[] | undefined;
  traverse(parse(filename, text), {
    CallExpression(p) {
      if (p.node.start !== call.range[0]) return;
      edits = proposal(p, dep.name, text, project.manualMemoization === "forbid", memo);
      p.stop();
    },
  });
  if (!edits || !verifyEffectEdit(filename, text, project, edits, fn.range[0])) return;
  return (fixer) => edits!.map((e) => fixer.replaceTextRange([e.start, e.end], e.text));
}
