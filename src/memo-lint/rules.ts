import type { CreateRule, Context } from "@oxlint/plugins";
import type { Program } from "typescript/sync";
import type { Compilation, EventLocation } from "../compile.js";
import { dirname, resolve } from "node:path";
import { hookName } from "../ast.js";
import { compileSource, unselectedTargets } from "../compile.js";
import { targetsIn } from "../inventory.js";
import { programFor } from "../types.js";
import { fixDroppedFirst, fixFirst, reportOnly, reportOnlySchema, withRepair } from "../repair.js";
import { perText } from "../per-text.js";
import { findProject } from "../project.js";
import { check, type ScopeSuggestion } from "../memo-scope/check.js";
import { plan } from "../selective/plan.js";
import { RULES, type Finding } from "./memo-lint.js";
import { analyze, repairMessage } from "./analyze.js";

// Oxlint can only report positions in the current text. Vite also correlates
// targets in other modules once both sources have actually been transformed.
export function selectionFindings(program: Program, file: string, events: EventLocation[]) {
  const targets = targetsIn(program, file).filter(
    (target) => target.file === file && !target.optOut,
  );
  return unselectedTargets(targets, new Map([[file, events]])).map(({ name, line, column }) => ({
    rule: "require-compilation" as const,
    kind: hookName(name) ? "hook-not-compiled" : "not-selected",
    file,
    loc: { line, column },
    function: name,
    facts: {},
    message: `${name === "(anonymous)" ? "匿名関数" : `\`${name}\``} は Compiler の対象に選ばれていません。`,
  }));
}

// Compile once per text. Share the IR with the fixer without pinning it in the cache.
const analysis = perText<{
  compilation: WeakRef<Compilation>;
  findings: ReturnType<typeof analyze>;
  locations: EventLocation[];
  selection?: ReturnType<typeof selectionFindings>;
}>((filename, text) => {
  const file = resolve(filename);
  const result = compileSource(file, text, { memoIr: true, sourcemap: true });
  return {
    compilation: new WeakRef(result),
    findings: analyze(file, text, result, findProject(dirname(file)), { deferDropAdvice: true }),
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

export const repairPlan = perText((filename, text, context) => {
  const file = resolve(filename);
  const project = findProject(dirname(file));
  if (!project) return;
  const { findings, compilation } = analysis(context);
  if (
    !findings.some((f) => f.rule === "no-dropped-memoization") &&
    !/useMemo|useCallback/.test(text)
  )
    return;
  const tips = new Map<Finding, string>();
  const edit = plan(file, text, project, compilation.deref(), findings, tips);
  return { edit, tips };
});

const redundantMemoization: CreateRule = {
  meta: { type: "problem", schema: [], fixable: "code" },
  create(context) {
    return {
      Program(node) {
        const edit = repairPlan(context)?.edit;
        if (edit?.kind !== "remove") return;
        context.report({
          node,
          loc: edit.loc,
          message: fixFirst + "\n" + edit.message,
          fix: (fixer) => fixer.replaceTextRange([0, context.sourceCode.text.length], edit.source),
        });
      },
    };
  },
};

function dropMessage(
  finding: Finding,
  result: NonNullable<ReturnType<typeof repairPlan>>,
  primary: boolean,
) {
  const { edit, tips } = result;
  if (!edit) {
    const tip = tips.get(finding);
    return tip && !finding.facts?.unit?.referencesBeforeDeclaration
      ? withRepair("no-dropped-memoization", tip + "\n" + finding.message)
      : repairMessage(finding);
  }
  // One edit covers the file. A sibling report may disappear as a result,
  // so defer its manual instructions until the user checks the new text.
  const preview = primary ? edit.message + "\n" : "";
  return withRepair("no-dropped-memoization", fixDroppedFirst + "\n" + preview + finding.message);
}

function memoRule(rule: string): CreateRule {
  const drop = rule === "no-dropped-memoization";
  return {
    meta: {
      type: "problem",
      schema: drop ? reportOnlySchema : [],
      fixable: drop ? "code" : undefined,
    },
    create(context) {
      return {
        Program(node) {
          if (drop && context.options[0] === reportOnly) {
            const file = resolve(context.filename);
            const { text } = context.sourceCode;
            const result = compileSource(file, text, { memoIr: true });
            for (const finding of analyze(file, text, result, undefined, { droppedOnly: true })) {
              context.report({
                node,
                loc: finding.loc ?? node.loc.start,
                message: "同梱の React Compiler でメモ化の消失を検出しました。" + finding.message,
              });
            }
            return;
          }
          let offered = false;
          for (const finding of findings(context, rule)) {
            if (finding.rule !== rule) continue;
            const repair = drop ? repairPlan(context) : undefined;
            const edit = repair?.edit;
            const primary =
              !offered &&
              edit?.kind === "restore" &&
              edit.loc.line === finding.loc?.line &&
              edit.loc.column === finding.loc.column;
            if (primary) offered = true;
            context.report({
              node,
              loc: finding.loc ?? node.loc.start,
              message: repair
                ? dropMessage(finding, repair, primary)
                : rule === "require-compilation"
                  ? withRepair(rule, finding.message, finding.kind)
                  : finding.message,
              fix: primary
                ? (fixer) =>
                    fixer.replaceTextRange([0, context.sourceCode.text.length], edit.source)
                : undefined,
            });
          }
        },
      };
    },
  };
}

function scopeMessage(report: ScopeSuggestion) {
  const { name, changes, comparisons, widerComparisons, moves, conversions } = report;
  const steps = [];
  if (moves.length) steps.push("宣言の並び替え");
  if (conversions.length) steps.push("宣言時のプリミティブ変換");
  const lines = [`\`${name}\` は${steps.join("と")}でメモ化の範囲を狭められます。`];
  for (const [label, items] of [
    ["依存元", changes],
    ["直接の比較条件", comparisons],
    ["直接の比較条件が増える箇所", widerComparisons],
  ] as const) {
    if (!items.length) continue;
    const details = items.map((c) => `\`${c.name}\` ${c.before}→${c.after}`);
    lines.push(label + "　" + details.join("、"));
  }
  lines.push(
    "警告を含めて第 1〜4 段が 0 件になったら、第 5 段は --fix でまとめて適用できます。再検査で第 1〜4 段の報告が増えたら今回の変更を戻してください。",
  );
  return withRepair("no-wide-memo-scope", lines.join("\n"));
}

const wideMemoScope: CreateRule = {
  meta: { type: "problem", schema: [], fixable: "code" },
  create(context) {
    return {
      Program(node) {
        const { compilation, findings } = analysis(context);
        const { reports } = check(resolve(context.filename), context.sourceCode.text, {
          compilation: compilation.deref(),
          findings,
        });
        for (const report of reports) {
          const { loc, range, text } = report.fix;
          context.report({
            node,
            loc,
            message: scopeMessage(report),
            fix: (fixer) => fixer.replaceTextRange(range, text),
          });
        }
      },
    };
  },
};

export const memoRules = {
  ...Object.fromEntries(Object.keys(RULES).map((name) => [name, memoRule(name)])),
  "no-wide-memo-scope": wideMemoScope,
  "no-redundant-memoization": redundantMemoization,
};
