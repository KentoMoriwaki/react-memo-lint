import type { expressionTypes } from "./types.js";
import type { SourceCode } from "@oxlint/plugins";
import {
  definition,
  isFunction,
  propertyName,
  reactAPI,
  unwrap,
  walk,
  type MaybeNode,
  type Node,
} from "./ast.js";

// Resolve the same binding on both sides of the Effect, including aliases
// introduced inside the callback. Do not match by the spelling of a variable.
function resolve(source: SourceCode, input: MaybeNode) {
  const seen = new Set<Node>();
  let node = unwrap(input);
  while (node?.type === "Identifier" && !seen.has(node)) {
    seen.add(node);
    const def = definition(source, node);
    if (def?.type === "FunctionName") return def.node;
    if (def?.type !== "Variable" || def.node.id.type !== "Identifier" || !def.node.init) break;
    node = unwrap(def.node.init);
  }
  return node;
}

function json(source: SourceCode, callee: Node, name: string) {
  const method = resolve(source, callee);
  if (!method) return false;
  let object: MaybeNode;
  if (method.type === "MemberExpression" && propertyName(method) === name) {
    object = resolve(source, method.object);
  } else {
    const def = definition(source, method);
    if (
      def?.type !== "Variable" ||
      def.name.parent?.type !== "Property" ||
      propertyName(def.name.parent) !== name
    )
      return false;
    object = resolve(source, def.node.init);
  }
  if (object?.type === "MemberExpression" && propertyName(object) === "JSON") {
    const root = object.object;
    return root.type === "Identifier" && root.name === "globalThis" && !definition(source, root);
  }
  return object?.type === "Identifier" && object.name === "JSON" && !definition(source, object);
}

function returned(source: SourceCode, node: MaybeNode) {
  if (!isFunction(node)) return [];
  if (node.body.type !== "BlockStatement") return [node.body];
  const values: Node[] = [];
  walk(
    source,
    node.body,
    (n) => {
      if (n.type === "ReturnStatement" && n.argument) values.push(n.argument);
    },
    true,
  );
  return values;
}

// Follow the value through simple fallbacks and memo factories. Retain
// identity so parsing an unrelated string never implicates this dependency.
function values(source: SourceCode, input: MaybeNode, seen = new Set<Node>()): Node[] {
  const node = resolve(source, input);
  if (!node || seen.has(node)) return [];
  seen.add(node);
  if (node.type === "LogicalExpression")
    return [node, ...values(source, node.left, seen), ...values(source, node.right, seen)];
  if (node.type === "ConditionalExpression")
    return [
      node,
      ...values(source, node.consequent, seen),
      ...values(source, node.alternate, seen),
    ];
  if (node.type === "CallExpression" && reactAPI(source, node.callee) === "useMemo")
    return [
      node,
      ...returned(source, resolve(source, node.arguments[0])).flatMap((v) =>
        values(source, v, seen),
      ),
    ];
  return [node];
}

// Array.toString and String(array) are equivalent to join(",") for plain arrays.
// Avoid treating String(id) or an arbitrary object's toString as an array encoding.
function delimiters(
  source: SourceCode,
  node: Node,
  typeOf: ReturnType<typeof expressionTypes>,
): MaybeNode[] {
  if (node.type !== "CallExpression") return [];
  const method = unwrap(node.callee);
  let receiver: MaybeNode;
  if (method.type === "MemberExpression") {
    if (propertyName(method) === "join") return [resolve(source, node.arguments[0])];
    if (propertyName(method) === "toString") receiver = method.object;
  } else if (
    method.type === "Identifier" &&
    method.name === "String" &&
    !definition(source, method)
  ) {
    receiver = node.arguments[0];
  }
  return receiver && ["Array", "ReadonlyArray"].includes(typeOf(receiver)?.getSymbol()?.name ?? "")
    ? [undefined]
    : [];
}

export function restoredDependency(
  source: SourceCode,
  dep: Node,
  callback: Node,
  typeOf: ReturnType<typeof expressionTypes>,
) {
  const key = resolve(source, dep);
  if (!key) return false;
  const encoded = values(source, key);
  const stringified = encoded.some(
    (v) => v.type === "CallExpression" && json(source, v.callee, "stringify"),
  );
  const joins = encoded.flatMap((v) => delimiters(source, v, typeOf));
  if (!stringified && !joins.length) return false;
  let fn = resolve(source, callback);
  if (fn?.type === "CallExpression" && reactAPI(source, fn.callee) === "useCallback")
    fn = resolve(source, fn.arguments[0]);
  if (!isFunction(fn)) return false;
  let restored = false;
  walk(source, fn.body, (n) => {
    if (n.type !== "CallExpression" || restored) return;
    if (
      stringified &&
      json(source, n.callee, "parse") &&
      values(source, n.arguments[0]).includes(key)
    )
      restored = true;
    if (
      n.callee.type === "MemberExpression" &&
      propertyName(n.callee) === "split" &&
      values(source, n.callee.object).includes(key)
    ) {
      const sep = resolve(source, n.arguments[0]);
      restored = joins.some((delim) => {
        if (!sep) return false;
        if (sep.type !== "Literal" || (delim && delim.type !== "Literal")) return true;
        return sep.value === (delim ? delim.value : ",");
      });
    }
  });
  return restored;
}
