import type { CreateRule, Context } from "@oxlint/plugins";
import type { Program } from "typescript/sync";
import type { EventLocation } from "../compile.js";
import { dirname, resolve } from "node:path";
import { hookName } from "../ast.js";
import { compileSource, unselectedTargets } from "../compile.js";
import { targetsIn } from "../inventory.js";
import { programFor } from "../types.js";
import { withRepair } from "../repair.js";
import { perText } from "../per-text.js";
import { findProject } from "../project.js";
import { RULES } from "./memo-lint.js";
import { analyze } from "./analyze.js";

// Oxlint can only report positions in the current text. Vite also correlates
// targets in other modules once both sources have actually been transformed.
export function selectionFindings(program: Program, file: string, events: EventLocation[]) {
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
const analysis = perText<{
  findings: ReturnType<typeof analyze>;
  locations: EventLocation[];
  selection?: ReturnType<typeof selectionFindings>;
}>((filename, text) => {
  const file = resolve(filename);
  const result = compileSource(file, text, { memoIr: true, sourcemap: true });
  return {
    findings: analyze(file, text, result, findProject(dirname(file))),
    locations: result.events.map(({ fnLoc }) => ({ fnLoc })),
  };
});

function findings(context: Context, rule: string) {
  const result = analysis(context);
  if (rule !== "require-compilation") return result.findings;
  const file = resolve(context.filename);
  return (result.selection ??= selectionFindings(
    programFor(file, context.sourceCode.text),
    file,
    result.locations,
  ));
}

function memoRule(rule: string): CreateRule {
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
              message:
                rule === "require-compilation"
                  ? withRepair(rule, finding.message, finding.kind)
                  : finding.message,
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
