import { resolve } from "node:path";
import { types as t } from "@babel/core";
import type { NodePath } from "@babel/traverse";
import { getTokenAtPosition } from "typescript/ast";
import { SymbolFlags, TypeFormatFlags } from "typescript/sync";
import { withTrialProgram } from "../types.js";
import type { Fn, Statement } from "../memo-scope/graph.js";
import { api, apply, type Edit } from "./edits.js";

function fresh(base: string, taken: (name: string) => boolean) {
  let name = base;
  for (let n = 2; taken(name); n++) name = base + n;
  return name;
}

function title(word: string) {
  return (
    word[0].toUpperCase() + (/^[A-Z]+$/.test(word) ? word.slice(1).toLowerCase() : word.slice(1))
  );
}

// Only pass a field to a list predicate if the same data property is
// already read unconditionally during render. Never lift an optional read,
// a method receiver, a ref access or a read from a deferred handler.
function projection(fn: Fn, init: t.Expression, name: string, source: string) {
  if (
    !t.isCallExpression(init) ||
    !t.isMemberExpression(init.callee) ||
    !t.isIdentifier(init.callee.object) ||
    init.callee.computed ||
    !t.isIdentifier(init.callee.property) ||
    !["filter", "map"].includes(init.callee.property.name)
  )
    return;
  const predicate = init.arguments[0];
  if (!t.isArrowFunctionExpression(predicate)) return;
  const binding = fn.scope.getBinding(name)!;
  if (binding.kind !== "param") return;
  const uses = binding.referencePaths.filter(
    (p) => p.node.start! >= init.start! && p.node.end! <= init.end!,
  );
  const member = uses[0]?.parent;
  if (
    !t.isMemberExpression(member) ||
    member.computed ||
    !t.isIdentifier(member.property) ||
    member.property.name === "current"
  )
    return;
  const key = member.property.name;
  const field = name + "." + key;
  const local = fresh(name + title(key), (id) =>
    uses.some((p) => p.scope.hasBinding(id) || p.scope.hasGlobal(id)),
  );
  const edits: Edit[] = [];
  for (const use of uses) {
    const path = use.parentPath;
    if (
      !path?.isMemberExpression() ||
      path.node.object !== use.node ||
      source.slice(path.node.start!, path.node.end!) !== field ||
      use.getFunctionParent()?.node !== predicate ||
      !path.isReferenced() ||
      path.parentPath.isCallExpression({ callee: path.node }) ||
      path.parentPath.isOptionalCallExpression() ||
      path.parentPath.isTaggedTemplateExpression() ||
      path.parentPath.isUpdateExpression() ||
      path.parentPath.isUnaryExpression({ operator: "delete" })
    )
      return;
    edits.push({
      start: path.node.start! - init.start!,
      end: path.node.end! - init.start!,
      text: local,
    });
  }
  const eager = binding.referencePaths.some((p) => {
    let path: NodePath | null = p.parentPath;
    if (
      !path?.isMemberExpression() ||
      path.node.object !== p.node ||
      source.slice(path.node.start!, path.node.end!) !== field
    )
      return false;
    while ((path = path.parentPath)) {
      if (path.isVariableDeclaration()) {
        const body = fn.node.body;
        const start = path.node.start!;
        return (
          path.parentPath.node === body &&
          t.isBlockStatement(body) &&
          body.body.every(
            (s) => s.end! <= init.start! || s.start! >= start || t.isVariableDeclaration(s),
          )
        );
      }
      if (
        !path.isCallExpression() &&
        !path.isObjectProperty() &&
        !path.isObjectExpression() &&
        !path.isArrayExpression() &&
        !path.isVariableDeclarator()
      )
        return false;
    }
    return false;
  });
  if (eager) return { local, field, edits, property: member.property, array: init.callee.object };
}

function parameters(file: string, source: string, fn: Fn, init: t.Expression, inputs: string[]) {
  return withTrialProgram(file, source, (program) => {
    const sf = program.getSourceFile(resolve(file));
    if (!sf) return;
    const checker = program.getProject().checker;
    const bindings = inputs.map((name) => fn.scope.getBinding(name)!);
    const types = checker.getTypeAtLocation(
      bindings.map((b) => getTokenAtPosition(sf, b.identifier.start!)!),
    );
    const params = [],
      args = [],
      edits: Edit[] = [];
    const fields = new Map<string, string>();
    for (const [i, name] of inputs.entries()) {
      const type = types[i];
      if (!type) return;
      const b = bindings[i];
      const projected = projection(fn, init, name, source);
      if (projected) {
        const token = getTokenAtPosition(sf, projected.property.start!)!;
        const symbol = checker.getSymbolAtLocation(token);
        const array = checker.getTypeAtLocation(getTokenAtPosition(sf, projected.array.start!)!);
        if (
          array &&
          checker.isArrayType(array) &&
          symbol &&
          symbol.flags & SymbolFlags.Property &&
          !(symbol.flags & SymbolFlags.Accessor)
        ) {
          const propertyType = checker.getTypeAtLocation(token);
          const text =
            propertyType &&
            checker.typeToString(propertyType, sf, TypeFormatFlags.UseFullyQualifiedType);
          if (text && text !== "any") {
            fields.set(projected.local, projected.field);
            args.push(projected.field);
            params.push(projected.local + ": " + text);
            edits.push(...projected.edits);
            continue;
          }
        }
      }
      // Prefer a module-visible return type over printing the entire shape
      // of a hook result, which may include many private or truncated types.
      const call = b.path.isVariableDeclarator() && b.path.get("init");
      const value = call && call.node;
      let text = checker.typeToString(type, sf, TypeFormatFlags.UseFullyQualifiedType);
      const annotation = b.identifier.typeAnnotation;
      if (
        text.startsWith("{") &&
        t.isTSTypeAnnotation(annotation) &&
        t.isTSTypeReference(annotation.typeAnnotation)
      ) {
        text = source.slice(annotation.typeAnnotation.start!, annotation.typeAnnotation.end!);
      } else if (
        text.startsWith("{") &&
        text.includes("...") &&
        value &&
        t.isCallExpression(value) &&
        t.isIdentifier(value.callee) &&
        b.path.isVariableDeclarator() &&
        b.identifier === b.path.node.id &&
        fn.scope.getBinding(value.callee.name)?.scope.path.isProgram()
      )
        text = "ReturnType<typeof " + value.callee.name + ">";
      // The Compiler recognizes ref parameters by name. Only rename a
      // proven React ref, keeping .current access inside the callback.
      let local = name;
      if (
        call &&
        call.isCallExpression() &&
        api(call) === "useRef" &&
        !/(^ref|Ref)$/.test(name) &&
        t.isFunction(init) &&
        b.path.isVariableDeclarator() &&
        b.identifier === b.path.node.id
      ) {
        const uses = b.referencePaths.filter(
          (p) => p.node.start! >= init.start! && p.node.end! <= init.end!,
        );
        if (
          uses.length &&
          uses.every(
            (p) =>
              t.isMemberExpression(p.parent) &&
              p.parent.object === p.node &&
              !p.parent.computed &&
              t.isIdentifier(p.parent.property, { name: "current" }),
          )
        ) {
          local = fresh(name + "Ref", (id) =>
            uses.some((p) => p.scope.hasBinding(id) || p.scope.hasGlobal(id)),
          );
          fields.set(local, name);
          for (const p of uses)
            edits.push({
              start: p.node.start! - init.start!,
              end: p.node.end! - init.start!,
              text: local,
            });
        }
      }
      args.push(name);
      params.push(local + ": " + (text === "any" ? "unknown" : text));
    }
    return { params: params.join(", "), args: args.join(", "), fields, edits };
  });
}

function diagnostics(file: string, source: string) {
  return withTrialProgram(file, source, (program) =>
    [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)].map(
      (d) => d.code + "/" + d.text,
    ),
  );
}

// A moved expression can lose contextual typing even when all names resolve.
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

export function extract(file: string, source: string, fn: Fn, target: Statement, owner: string) {
  const { id, init } = target.declarations[0];
  if (!init || !fn.scope.parent?.path.isProgram()) return;
  const suffix = t.isIdentifier(id)
    ? id.name
    : t.isObjectPattern(id) &&
        t.isCallExpression(init) &&
        t.isIdentifier(init.callee) &&
        id.properties.every((p) => t.isObjectProperty(p) && !p.computed && t.isIdentifier(p.value))
      ? init.callee.name
      : undefined;
  if (!suffix) return;
  // These references would resolve in a different function after extraction.
  let unsafe = false;
  t.traverseFast(init, (node) => {
    if (
      t.isThisExpression(node) ||
      t.isSuper(node) ||
      t.isMetaProperty(node) ||
      t.isIdentifier(node, { name: "arguments" }) ||
      t.isIdentifier(node, { name: "eval" })
    )
      unsafe = true;
  });
  if (unsafe) return;
  const input = parameters(file, source, fn, init, [...target.reads]);
  if (!input || /import\(["'](?:\/|[A-Za-z]:)/.test(input.params)) return;
  const base = "use" + title(owner.replace(/^use(?=[A-Z0-9])/, "")) + title(suffix);
  if (!/^use[A-Z0-9]/.test(base)) return;
  const hook = fresh(
    base,
    (id) => source.includes(id) || fn.scope.hasBinding(id) || fn.scope.hasGlobal(id),
  );
  // A parameter type can refer to the enclosing function's own generic.
  // Preserve its constraints and explicitly pass the same type arguments.
  const types = fn.node.typeParameters;
  const generics = t.isTSTypeParameterDeclaration(types) ? types : undefined;
  const typeParams = generics ? source.slice(generics.start!, generics.end!) : "";
  const typeArgs = generics ? "<" + generics.params.map((p) => p.name).join(", ") + ">" : "";
  const call = hook + typeArgs + "(" + input.args + ")";
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const gap = source.endsWith("\n") ? newline : newline + newline;
  const expression = apply(source.slice(init.start!, init.end!), input.edits);
  const annotation = "typeAnnotation" in id ? id.typeAnnotation : undefined;
  const result = annotation ? source.slice(annotation.start!, annotation.end!) : "";
  const declaration = [
    "function " + hook + typeParams + "(" + input.params + ")" + result + " {",
    '  "use memo";',
    "  return " + (t.isSequenceExpression(init) ? "(" + expression + ")" : expression) + ";",
    "}",
  ].join(newline);
  const edits: Edit[] = [
    { start: init.start!, end: init.end!, text: call },
    { start: source.length, end: source.length, text: gap + declaration + newline },
  ];
  return {
    edits,
    label: ' の計算を "use memo" 付きの ' + call + " に分けます。",
    hook,
    fields: input.fields,
  };
}
