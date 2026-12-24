import { dirname } from "node:path";
import { compileSource } from "../compile.mjs";
import { perText } from "../per-text.mjs";
import { findProject } from "../project.mjs";
import { RULES } from "./memo-lint.cjs";
import { analyze } from "./analyze.mjs";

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
