import { dirname, resolve } from "node:path";
import { hookName } from "../ast.mjs";
import { compileSource, unselectedTargets } from "../compile.mjs";
import { targetsIn } from "../inventory.mjs";
import { programFor } from "../types.mjs";
import { perText } from "../per-text.mjs";
import { findProject } from "../project.mjs";
import { RULES } from "./memo-lint.cjs";
import { analyze } from "./analyze.mjs";

// Oxlint can only report positions in the current text. Vite also correlates
// targets in other modules once both sources have actually been transformed.
export function selectionFindings(program, file, events) {
  const targets = targetsIn(program, file).filter(
    (target) => target.file === file && !target.optOut,
  );
  return unselectedTargets(targets, new Map([[file, events]])).map(({ name, line, column }) => ({
    rule: "require-compilation",
    kind: hookName(name) ? "hook-not-compiled" : "not-selected",
    file,
    loc: { line, column },
    function: name,
    facts: {},
    message: `${name === "(anonymous)" ? "匿名関数" : `\`${name}\``} は Compiler の対象に選ばれていません。`,
  }));
}

// Compile once per text. Keep only positions and findings, never the Compiler's IR.
const analysis = perText((filename, text) => {
  const file = resolve(filename);
  const result = compileSource(file, text, { memoIr: true, sourcemap: true });
  return {
    findings: analyze(file, text, result, findProject(dirname(file))),
    locations: result.events.map(({ fnLoc }) => ({ fnLoc })),
  };
});

function findings(context, rule) {
  const result = analysis(context);
  if (rule !== "require-compilation") return result.findings;
  const file = resolve(context.filename);
  return (result.selection ??= selectionFindings(
    programFor(file, context.sourceCode.text),
    file,
    result.locations,
  ));
}

function memoRule(rule) {
  return {
    meta: { type: "problem", schema: [] },
    create(context) {
      return {
        Program(node) {
          for (const finding of findings(context, rule)) {
            if (finding.rule !== rule) continue;
            context.report({
              node,
              loc: finding.loc ?? node.loc.start,
              message: finding.message,
            });
          }
        },
      };
    },
  };
}

export const memoRules = Object.fromEntries(
  Object.keys(RULES).map((name) => [name, memoRule(name)]),
);
