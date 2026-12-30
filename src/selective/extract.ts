import { resolve } from "node:path";
import { types as t } from "@babel/core";
import { getTokenAtPosition } from "typescript/ast";
import { withTrialProgram } from "../types.js";
import type { Fn, Statement } from "../memo-scope/graph.js";
import type { Edit } from "./edits.js";

// Use the module as the enclosing scope when printing types. An inferred
// type might still refer to a type parameter or a local type alias.
function parameters(file: string, source: string, fn: Fn, inputs: string[]) {
  return withTrialProgram(file, source, (program) => {
    const sf = program.getSourceFile(resolve(file));
    if (!sf) return;
    const checker = program.getProject().checker;
    const types = checker.getTypeAtLocation(
      inputs.map((name) => getTokenAtPosition(sf, fn.scope.getBinding(name)!.identifier.start!)!),
    );
    const params = [];
    for (const [i, name] of inputs.entries()) {
      const type = types[i];
      if (!type) return;
      const text = checker.typeToString(type, sf);
      params.push(name + ": " + (text === "any" ? "unknown" : text));
    }
    return params.join(", ");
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

export function extract(file: string, source: string, fn: Fn, target: Statement) {
  const { id, init } = target.declarations[0];
  if (!t.isIdentifier(id) || !init || !fn.scope.parent?.path.isProgram()) return;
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
  const inputs = [...target.reads];
  const params = parameters(file, source, fn, inputs);
  if (params === undefined) return;
  const suffix = id.name[0].toUpperCase() + id.name.slice(1);
  const base =
    /^(Memo|Callback|State|Reducer|Ref|Effect|Context|Transition)$/.test(suffix) ||
    !/^[A-Z0-9]/.test(suffix)
      ? "useDerived" + suffix
      : "use" + suffix;
  let hook = base;
  // Avoid both shadowing and capturing an unbound name elsewhere in the file.
  for (
    let n = 2;
    source.includes(hook) || fn.scope.hasBinding(hook) || fn.scope.hasGlobal(hook);
    n++
  )
    hook = base + n;
  const call = hook + "(" + inputs.join(", ") + ")";
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const gap = source.endsWith("\n") ? newline : newline + newline;
  const expression = source.slice(init.start!, init.end!);
  const declaration = [
    "function " + hook + "(" + params + ") {",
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
  };
}
