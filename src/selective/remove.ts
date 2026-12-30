import { resolve } from "node:path";
import { withTrialProgram } from "../types.js";
import { traverse, types as t } from "@babel/core";
import type { Binding, NodePath } from "@babel/traverse";
import type { Position } from "../compile.js";
import { api, reactImport, type Edit } from "./edits.js";

type Call = NodePath<t.CallExpression>;

// Effect aliases must keep the same protections as the original import.
// Only follow const bindings, never evaluate an arbitrary callee.
function effectName(path: NodePath, seen = new Set<t.Node>()): string | undefined {
  if (seen.has(path.node)) return;
  seen.add(path.node);
  if (
    path.isTSAsExpression() ||
    path.isTSTypeAssertion() ||
    path.isTSSatisfiesExpression() ||
    path.isTSNonNullExpression()
  )
    return effectName(path.get("expression") as NodePath, seen);
  if (path.isMemberExpression() && effectName(path.get("object") as NodePath, seen) === "*") {
    const p = path.node.property;
    if (!path.node.computed && t.isIdentifier(p)) return p.name;
    if (t.isStringLiteral(p)) return p.value;
  }
  if (!path.isIdentifier()) return;
  const binding = path.scope.getBinding(path.node.name);
  if (!binding) return path.node.name;
  const decl = binding.path;
  if (!decl.isVariableDeclarator() || binding.kind !== "const") return reactImport(decl);
  const init = decl.get("init");
  if (!init.node) return;
  const name = effectName(init as NodePath, seen);
  if (t.isIdentifier(decl.node.id)) return name;
  if (name === "*" && t.isObjectPattern(decl.node.id)) {
    for (const prop of decl.node.id.properties) {
      if (t.isObjectProperty(prop) && t.isIdentifier(prop.value, { name: path.node.name })) {
        if (!prop.computed && t.isIdentifier(prop.key)) return prop.key.name;
        if (t.isStringLiteral(prop.key)) return prop.key.value;
      }
    }
  }
}

// A memo can be the stable hook result required by no-effect-derived-dependencies.
// Keep it through const aliases and projections too. A generated JS comparison
// alone cannot detect this source-level constraint.
function effectInputs(ast: t.File) {
  const protectedBindings = new Set<Binding>();
  function protect(path: NodePath<t.Node | null | undefined>) {
    if (path.isLogicalExpression()) {
      if (path.node.operator !== "&&") protect(path.get("left"));
      return protect(path.get("right"));
    }
    if (path.isConditionalExpression()) {
      protect(path.get("consequent"));
      return protect(path.get("alternate"));
    }
    if (path.isCallExpression() || path.isOptionalCallExpression()) {
      const callee = path.get("callee") as NodePath;
      if (callee.isMemberExpression() || callee.isOptionalMemberExpression()) {
        const { property, computed } = callee.node;
        const method =
          !computed && t.isIdentifier(property)
            ? property.name
            : t.isStringLiteral(property)
              ? property.value
              : "";
        if (["at", "find", "findLast", "get"].includes(method))
          protect(callee.get("object") as NodePath);
      }
      return;
    }
    if (path.isMemberExpression() || path.isOptionalMemberExpression())
      return protect(path.get("object") as NodePath);
    if (
      path.isTSAsExpression() ||
      path.isTSTypeAssertion() ||
      path.isTSNonNullExpression() ||
      path.isTSSatisfiesExpression()
    )
      return protect(path.get("expression") as NodePath);
    if (!path.isIdentifier()) return;
    const binding = path.scope.getBinding(path.node.name);
    if (!binding || protectedBindings.has(binding)) return;
    protectedBindings.add(binding);
    if (binding.path.isVariableDeclarator()) protect(binding.path.get("init"));
  }
  traverse(ast, {
    CallExpression(p) {
      if (p.node.arguments.length < 2) return;
      const name = effectName(p.get("callee") as NodePath) ?? "";
      if (!/^use(Effect|LayoutEffect|InsertionEffect)$/.test(name)) return;
      let deps: NodePath | undefined = p.get("arguments")[1];
      while (
        deps?.isTSAsExpression() ||
        deps?.isTSTypeAssertion() ||
        deps?.isTSSatisfiesExpression() ||
        deps?.isTSNonNullExpression()
      )
        deps = deps.get("expression") as NodePath;
      if (deps?.isArrayExpression()) for (const element of deps.get("elements")) protect(element);
    },
  });
  return protectedBindings;
}

function unusedImport(source: string, call: Call): Edit | undefined {
  const id = call.node.callee;
  if (!t.isIdentifier(id)) return;
  const binding = call.scope.getBinding(id.name)!;
  if (!binding.path.isImportSpecifier() || binding.referencePaths.some((p) => p.node !== id))
    return;
  const decl = binding.path.parentPath;
  if (!decl.isImportDeclaration()) return;
  const specs = decl.node.specifiers;
  const i = specs.indexOf(binding.path.node);
  let start = decl.node.start!,
    end = decl.node.end!;
  if (specs.length === 1) {
    end += source.slice(end).match(/^\r?\n/)?.[0].length ?? 0;
  } else if (i > 0 && t.isImportSpecifier(specs[i - 1])) {
    start = specs[i - 1].end!;
    end = specs[i].end!;
  } else if (specs[i + 1]) {
    start = specs[i].start!;
    end = specs[i + 1].start!;
  } else start = specs[i - 1].end!; // default import and one named specifier
  return { start, end, text: "" };
}

function unwrap(source: string, call: Call, hook: string, keep: Set<Binding>) {
  const node = call.node;
  const [fn, deps] = node.arguments;
  if (
    node.arguments.length !== 2 ||
    !t.isArrayExpression(deps) ||
    deps.elements.some((e) => !e || t.isSpreadElement(e)) ||
    (!t.isArrowFunctionExpression(fn) && !t.isFunctionExpression(fn))
  )
    return;
  const parent = call.parentPath;
  const decl = parent.isVariableDeclarator() && parent.node.init === node ? parent.node : undefined;
  if (!decl && !parent.isReturnStatement() && !parent.isArrowFunctionExpression()) return;
  if (
    decl &&
    Object.keys(t.getBindingIdentifiers(decl.id)).some((name) =>
      keep.has(call.scope.getBinding(name)!),
    )
  )
    return;
  const slice = (n: t.Node) => source.slice(n.start!, n.end!);
  const edits: Edit[] = [];
  const types = node.typeParameters;
  if (types) {
    if (
      !t.isTSTypeParameterInstantiation(types) ||
      types.params.length !== 1 ||
      !decl ||
      !t.isIdentifier(decl.id) ||
      decl.id.typeAnnotation
    )
      return;
    edits.push({ start: decl.id.end!, end: decl.id.end!, text: ": " + slice(types.params[0]) });
  }
  let text = slice(fn);
  if (hook === "useMemo") {
    if (!t.isArrowFunctionExpression(fn) || fn.params.length || fn.async) return;
    const body = fn.body;
    const expr = !t.isBlockStatement(body)
      ? body
      : body.body.length === 1 && !body.directives.length && t.isReturnStatement(body.body[0])
        ? body.body[0].argument
        : undefined;
    if (expr) text = decl && !t.isSequenceExpression(expr) ? slice(expr) : "(" + slice(expr) + ")";
    else text = "(" + text + ")()";
  } else if (!decl) text = "(" + text + ")";
  edits.push({ start: node.start!, end: node.end!, text });
  const unused = unusedImport(source, call);
  if (unused) edits.push(unused);
  return edits;
}

export function removals(ast: t.File, source: string, compiled: Set<number>) {
  const keep = effectInputs(ast);
  const proposals: { edits: Edit[]; label: string; loc: Position; typed: boolean }[] = [];
  traverse(ast, {
    CallExpression(call) {
      const hook = api(call);
      if (hook !== "useMemo" && hook !== "useCallback") return;
      const fn = call.getFunctionParent();
      if (!fn || !compiled.has(fn.node.start!)) return;
      const edits = unwrap(source, call, hook, keep);
      if (edits)
        proposals.push({
          edits,
          label: hook,
          loc: call.node.loc!.start,
          typed: !!call.node.typeParameters,
        });
    },
  });
  return proposals.reverse();
}

function diagnostics(file: string, source: string) {
  return withTrialProgram(file, source, (program) =>
    [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)].map(
      (d) => d.code + "/" + d.text,
    ),
  );
}

// Moving the generic argument to the declaration can change excess property checks.
export function typeChecks(file: string, source: string, text: string) {
  file = resolve(file);
  const issues = diagnostics(file, source);
  for (const issue of diagnostics(file, text)) {
    const i = issues.indexOf(issue);
    if (i < 0) return false;
    issues.splice(i, 1);
  }
  return true;
}
