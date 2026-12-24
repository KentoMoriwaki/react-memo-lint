import { dirname } from "node:path";
import { compileSource } from "../compile.mjs";
import { perText } from "../per-text.mjs";
import { findProject } from "../project.mjs";
import { analyze, diagnosticMessage } from "./analyze.mjs";

// Only findings stay in the cache. The AST and the IR belong to one text.
const findings = perText((filename, text) => {
  const result = compileSource(filename, text, { memoIr: true, sourcemap: true });
  return analyze(filename, text, result, findProject(dirname(filename)));
});

function memoRule(rule) {
  return {
    meta: { type: "problem", schema: [] },
    create(context) {
      return {
        Program(node) {
          for (const finding of findings(context)) {
            if (finding.rule !== rule) continue;
            context.report({
              node,
              loc: finding.loc ?? node.loc.start,
              message: diagnosticMessage(finding),
            });
          }
        },
      };
    },
  };
}

export const memoRules = {
  compile: memoRule("compile"),
  "manual-memo": memoRule("manual-memo"),
  "dropped-memo": memoRule("dropped-memo"),
  "unstable-hook-result": memoRule("unstable-hook-result"),
  "no-contract": memoRule("no-contract"),
};
