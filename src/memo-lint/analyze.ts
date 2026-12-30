import type { Compilation } from "../compile.js";
import { defaultManualMemoization, type Project } from "../project.js";
import babel from "@babel/core";
import { explainDropped, parse } from "../inspect.js";
import { suppressesReact } from "../suppression.js";
import { fixDroppedFirst, withRepair } from "../repair.js";
import { version } from "../version.js";
import { createMemoLint, type Finding } from "./memo-lint.js";
import { replay } from "./replay.js";

// Both paths inspect the exact source and IR of one transform. Vite only needs
// the dropped scopes and suppression comments, not the other Oxlint rules.
export function analyze(
  filename: string,
  text: string,
  result: Compilation,
  project: Project | undefined,
  {
    vite = false,
    droppedOnly = false,
    deferDropAdvice = false,
    trial,
  }: {
    vite?: boolean;
    droppedOnly?: boolean;
    deferDropAdvice?: boolean;
    trial?: babel.types.File;
  } = {},
) {
  let ast = trial;
  const astFor = () => (ast ??= parse(filename, text));
  const lint = createMemoLint({
    babel,
    contracts: project?.contracts,
    aliases: project?.aliases,
    compilerVersion: version,
  });
  replay(filename, result.events, lint.logger);
  const { findings } = lint.result({ files: vite || droppedOnly ? [] : [filename], astFor });
  if (trial) return findings;
  const dropped = findings.filter((f) => f.rule === "no-dropped-memoization");
  // Scope verification only needs the affected functions. The explanation
  // would parse the generated code and inspect guards for excluded functions.
  if (droppedOnly) return dropped;
  if (dropped.length) explainDropped(filename, text, astFor(), result, dropped);
  if (vite && /(?:eslint|oxlint)/.test(text)) {
    for (const comment of astFor().comments ?? []) {
      if (suppressesReact(comment.value))
        findings.push({
          rule: "no-lint-suppression",
          loc: comment.loc!.start,
          message: "React のルールや lint 全体を無効にするコメントを削除してください。",
        });
    }
  }
  const selective = (project?.manualMemoization ?? defaultManualMemoization) === "selective";
  for (const finding of findings) {
    const drop = selective && finding.rule === "no-dropped-memoization";
    // Oxlint can distinguish a verified file edit from a remaining manual
    // repair. Vite and standalone analysis only know that a scope was lost.
    if (drop && project && deferDropAdvice) continue;
    finding.message = (drop ? fixDroppedFirst + "\n" : "") + repairMessage(finding, selective);
  }
  return findings;
}

export function repairMessage(finding: Finding, selective: boolean) {
  const refs = finding.facts?.unit?.referencesBeforeDeclaration;
  let { kind, message } = finding;
  if (refs) {
    const targets = refs
      .map(({ name, line }) => (line ? "L" + line + " の " : "") + "`" + name + "`")
      .join("、");
    const order =
      "同じ単位では、宣言前の参照（" +
      targets +
      "）を先に直し、再検査してください。ほかの報告も一緒に消えることがあります。";
    message = order + "\n" + message;
    // Don't recommend an independent rewrite until the next lint pass.
    if (kind !== "hoisted-hook-value" && kind !== "hoisted-declaration") kind = undefined;
  }
  return withRepair(finding.rule, message, kind, selective);
}
