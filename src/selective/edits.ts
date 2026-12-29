import { types as t } from "@babel/core";
import type { NodePath } from "@babel/traverse";

export interface Edit {
  start: number;
  end: number;
  text: string;
}

export function apply(source: string, edits: Edit[]) {
  for (const { start, end, text } of edits.toSorted((a, b) => b.start - a.start))
    source = source.slice(0, start) + text + source.slice(end);
  return source;
}

export function reactImport(path: NodePath) {
  if (
    !path.isImportSpecifier() &&
    !path.isImportDefaultSpecifier() &&
    !path.isImportNamespaceSpecifier()
  )
    return;
  const decl = path.parentPath;
  if (
    !decl.isImportDeclaration() ||
    decl.node.source.value !== "react" ||
    decl.node.importKind === "type"
  )
    return;
  if (!path.isImportSpecifier()) return "*";
  if (path.node.importKind !== "type" && t.isIdentifier(path.node.imported))
    return path.node.imported.name;
}

export function api(call: NodePath<t.CallExpression>) {
  const c = call.node.callee;
  if (t.isIdentifier(c)) {
    const binding = call.scope.getBinding(c.name);
    if (binding) return reactImport(binding.path);
  }
  if (
    t.isMemberExpression(c) &&
    !c.computed &&
    t.isIdentifier(c.object) &&
    t.isIdentifier(c.property)
  ) {
    const binding = call.scope.getBinding(c.object.name);
    if (binding && reactImport(binding.path) === "*") return c.property.name;
  }
}
