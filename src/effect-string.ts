import type { SourceCode } from "@oxlint/plugins";
import { TypeFlags } from "typescript/sync";
import type { expressionTypes } from "./types.js";
import {
  definition,
  enclosingFunction,
  isFunction,
  propertyName,
  reactAPI,
  unwrap,
  walk,
  type FunctionNode,
  type MaybeNode,
  type Node,
} from "./ast.js";

export function effectString(
  source: SourceCode,
  dep: Node,
  fn: FunctionNode,
  effects: Set<Node>,
  typeOf: ReturnType<typeof expressionTypes>,
  memo?: Node,
) {
  // Follow aliases and named callbacks, stopping at the render boundary.
  const checked = new Set<Node>();
  function onlyUsedHere(decl: Node): boolean {
    if (checked.has(decl)) return true;
    checked.add(decl);
    const [binding] = source.getDeclaredVariables(decl);
    return (
      !!binding &&
      binding.references.every((ref) => {
        if (!ref.isReadOnly()) return true;
        const ancestors = source.getAncestors(ref.identifier) as Node[];
        if (ancestors.some((p) => p === memo || effects.has(p))) return true;
        for (const p of ancestors.toReversed()) {
          if (p === fn) break;
          if (p.type === "FunctionDeclaration") return onlyUsedHere(p);
          if (p.type !== "VariableDeclarator" || p.id.type !== "Identifier") continue;
          const init = unwrap(p.init);
          if (
            init === ref.identifier ||
            isFunction(init) ||
            (init?.type === "CallExpression" &&
              ["useCallback", "useMemo"].includes(reactAPI(source, init.callee) ?? ""))
          )
            return onlyUsedHere(p);
        }
        return false;
      })
    );
  }

  const seen = new Set<Node>();
  const isString = (n: Node) =>
    !!((typeOf(n)?.getNonNullableType().flags ?? 0) & TypeFlags.StringLike);
  function built(input: MaybeNode): boolean {
    const n = unwrap(input);
    if (!n || seen.has(n)) return false;
    seen.add(n);
    if (n.type === "Identifier") {
      const def = definition(source, n);
      if (
        def?.type !== "Variable" ||
        def.node.id.type !== "Identifier" ||
        !source.getAncestors(def.node).includes(fn)
      )
        return false;
      const assembled =
        built(def.node.init) ||
        (def.parent.kind !== "const" &&
          source.getDeclaredVariables(def.node)[0]?.references.some(({ identifier }) => {
            const p = identifier.parent;
            if (
              p.type !== "AssignmentExpression" ||
              p.left !== identifier ||
              enclosingFunction(source, p) !== fn
            )
              return false;
            return p.operator === "+=" ? isString(p) : p.operator === "=" && built(p.right);
          }));
      return !!assembled && onlyUsedHere(def.node);
    }
    if (n.type === "TemplateLiteral") return n.expressions.length > 0;
    if (n.type === "BinaryExpression" && n.operator === "+")
      return isString(n) || isString(n.left) || isString(n.right);
    if (n.type === "ConditionalExpression") return built(n.consequent) || built(n.alternate);
    if (n.type === "LogicalExpression") return built(n.left) || built(n.right);
    if (n.type === "TaggedTemplateExpression")
      return (
        n.quasi.expressions.length > 0 &&
        typeOf(n.tag)?.getSymbol()?.getParent()?.name === "StringConstructor"
      );
    if (n.type !== "CallExpression") return false;
    const callee = unwrap(n.callee);
    if (reactAPI(source, callee) === "useMemo") {
      const factory = unwrap(n.arguments[0]);
      if (!isFunction(factory)) return false;
      if (factory.body.type !== "BlockStatement") return built(factory.body);
      let found = false;
      walk(
        source,
        factory.body,
        (part) => {
          if (part.type === "ReturnStatement" && built(part.argument)) found = true;
        },
        true,
      );
      return found;
    }
    // The method symbol also covers aliases such as const { stringify } = JSON.
    const method = typeOf(callee)?.getSymbol();
    if (method?.name === "stringify") return method.getParent()?.name === "JSON";
    if (method?.name === "StringConstructor") return n.arguments.length > 0;
    if (callee.type !== "MemberExpression") return false;
    const name = propertyName(callee);
    return (name === "join" || name === "toString" || name === "concat") && isString(n);
  }
  return built(dep);
}
