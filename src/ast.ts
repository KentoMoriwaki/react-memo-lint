import type { ESTree, Definition, SourceCode, Scope } from "@oxlint/plugins";

export type Node = ESTree.Node;
export type MaybeNode = Node | null | undefined;
export type FunctionNode =
  | ESTree.ArrowFunctionExpression
  | (ESTree.Function & { body: ESTree.FunctionBody });
// Oxlint exposes a single Definition interface for all binding kinds.
type Binding = Definition &
  (
    | { type: "Variable"; node: ESTree.VariableDeclarator; parent: ESTree.VariableDeclaration }
    | {
        type: "ImportBinding";
        node: ESTree.ImportDeclarationSpecifier;
        parent: ESTree.ImportDeclaration;
      }
    | { type: Exclude<Definition["type"], "Variable" | "ImportBinding"> }
  );
export const hookName = (name?: string | null) => name === "use" || /^use[A-Z0-9]/.test(name ?? "");
export const componentName = (name?: string | null) => /^[A-Z]/.test(name ?? "");

export function isFunction(node: MaybeNode): node is FunctionNode {
  return ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"].includes(
    node?.type ?? "",
  );
}

export function unwrap(node: Node): Node;
export function unwrap(node: MaybeNode): MaybeNode;
export function unwrap(node: MaybeNode): MaybeNode {
  while (
    node &&
    (node.type === "ChainExpression" ||
      node.type === "TSAsExpression" ||
      node.type === "TSSatisfiesExpression" ||
      node.type === "TSNonNullExpression" ||
      node.type === "TSTypeAssertion" ||
      node.type === "TSInstantiationExpression")
  ) {
    node = node.expression;
  }
  return node;
}

export function propertyName(node: MaybeNode) {
  if (!node) return undefined;
  const property = "property" in node ? node.property : "key" in node ? node.key : undefined;
  return !("computed" in node && node.computed) && property?.type === "Identifier"
    ? property.name
    : property?.type === "Literal" && typeof property.value === "string"
      ? property.value
      : undefined;
}

export function definition(source: SourceCode, node: MaybeNode) {
  if (node?.type !== "Identifier") return undefined;
  for (let scope: Scope | null = source.getScope(node); scope; scope = scope.upper) {
    const variable = scope.set.get(node.name);
    if (variable) return variable.defs.length === 1 ? (variable.defs[0] as Binding) : undefined;
  }
}

function importInfo(source: SourceCode, node: MaybeNode) {
  const def = definition(source, node);
  if (def?.type !== "ImportBinding") return undefined;
  const specifier = def.node;
  return {
    specifier,
    module: def.parent.source.value,
    name:
      specifier.type === "ImportSpecifier"
        ? specifier.imported.type === "Identifier"
          ? specifier.imported.name
          : specifier.imported.value
        : "*",
  };
}

export function reactNamespace(
  source: SourceCode,
  node: MaybeNode,
  seen = new Set<Node>(),
): boolean {
  node = unwrap(node);
  if (!node || seen.has(node)) return false;
  seen.add(node);
  const info = importInfo(source, node);
  if (info?.module === "react" && info.name === "*") return true;
  const def = definition(source, node);
  return (
    def?.type === "Variable" &&
    def.parent.kind === "const" &&
    def.node.id.type === "Identifier" &&
    reactNamespace(source, def.node.init, seen)
  );
}

export function reactAPI(source: SourceCode, node: MaybeNode) {
  return reactReference(source, node)?.name;
}

// Keep the original reference so a call can replace a diagnostic on its import.
export function reactReference(
  source: SourceCode,
  node: MaybeNode,
  seen = new Set<Node>(),
): { name: string | undefined; node: Node } | undefined {
  node = unwrap(node);
  if (!node || seen.has(node)) return undefined;
  seen.add(node);
  if (node.type === "Identifier") {
    const imported = importInfo(source, node);
    if (imported?.module === "react") return { name: imported.name, node: imported.specifier };
    const def = definition(source, node);
    if (def?.type === "Variable" && def.parent.kind === "const") {
      if (def.node.id.type === "Identifier") return reactReference(source, def.node.init, seen);
      if (def.node.id.type === "ObjectPattern" && reactNamespace(source, def.node.init)) {
        const property = def.node.id.properties.find(
          (prop) =>
            prop.type === "Property" &&
            prop.value.type === "Identifier" &&
            prop.value.name === node.name,
        );
        if (property) return { name: propertyName(property), node: property };
      }
    }
  }
  if (node.type === "MemberExpression" && reactNamespace(source, node.object))
    return { name: propertyName(node), node };
}

export function hookCall(source: SourceCode, node: MaybeNode) {
  node = unwrap(node);
  if (node?.type !== "CallExpression") return false;
  const callee = unwrap(node.callee);
  const api = reactAPI(source, callee);
  if (api) return hookName(api);
  if (callee.type === "Identifier") {
    const info = importInfo(source, callee);
    return hookName(info?.name ?? callee.name);
  }
  return (
    callee.type === "MemberExpression" &&
    callee.object.type === "Identifier" &&
    (componentName(callee.object.name) || importInfo(source, callee.object)?.name === "*") &&
    hookName(propertyName(callee))
  );
}

export function walk(
  source: SourceCode,
  node: MaybeNode,
  visit: (child: Node) => void,
  skipFunctions = false,
) {
  if (!node) return;
  visit(node);
  if (skipFunctions && isFunction(node)) return;
  for (const key of source.visitorKeys[node.type] ?? []) {
    const children = (node as unknown as Record<string, MaybeNode | MaybeNode[]>)[key];
    for (const child of Array.isArray(children) ? children : [children]) {
      if (child?.type) walk(source, child, visit, skipFunctions);
    }
  }
}

export function enclosingFunction(source: SourceCode, node: Node) {
  return (source.getAncestors(node) as Node[]).findLast(isFunction);
}
