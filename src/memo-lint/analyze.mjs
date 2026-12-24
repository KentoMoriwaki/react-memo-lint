import babel from "@babel/core";
import { explainDropped } from "../inspect.mjs";
import { suppressesReact } from "../suppression.mjs";
import { version } from "../version.mjs";
import detector from "./detector.cjs";
import { createMemoLint } from "./memo-lint.cjs";
import { replay } from "./replay.mjs";

const fixes = {
  "unfrozen-across-hooks": "hook 同士の順序を保ち、値の計算を hook の後に移してください。",
  "unfrozen-hook-input": '計算を "use memo" 付きの hook に分け、戻り値を渡してください。',
  "ref-across-hooks": "ref と、それを直接使う処理を同じ hook に移してください。",
  "rest-param-across-hooks":
    "引数をそのまま受け取り、残りのプロパティを hook の後で取り出してください。",
  "hoisted-hook-value": "hook の戻り値を宣言してから、それを使う関数を定義してください。",
  "hoisted-declaration": "参照より先に宣言できるか、クロージャの位置を確認してください。",
  "use-in-expression": "条件を保ったまま use() の結果を変数に取り出してください。",
  "use-in-loop": "ループの処理を子コンポーネントに分け、そこで use() を呼んでください。",
  "lifetime-memo": "マウント中保持する値は useState の初期化関数で作ってください。",
  "custom-compare": "比較関数がどの props をどう比較しているか確認してください。",
};

// Both paths inspect the exact source and IR of one transform. Vite only needs
// the dropped scopes and suppression comments, not the other Oxlint rules.
export function analyze(filename, text, result, project, { vite = false } = {}) {
  let ast;
  const astFor = () =>
    (ast ??= babel.parseSync(text, {
      filename,
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: detector.parserPluginsFor(filename) },
    }));
  const lint = createMemoLint({
    babel,
    contracts: project?.contracts,
    aliases: project?.aliases,
    compilerVersion: version,
  });
  replay(filename, result.events, lint.logger);
  const { findings } = lint.result({ files: vite ? [] : [filename], astFor });
  const dropped = findings.filter((f) => f.rule === "dropped-memo");
  if (dropped.length) explainDropped(filename, text, astFor(), result, dropped);
  for (const finding of findings) {
    if (fixes[finding.kind]) finding.message += "\n" + fixes[finding.kind];
  }
  if (vite && /(?:eslint|oxlint)/.test(text)) {
    for (const comment of astFor().comments) {
      if (suppressesReact(comment.value))
        findings.push({
          rule: "LintSuppression",
          loc: comment.loc.start,
          message: "React のルールや lint 全体を無効にするコメントを削除してください。",
        });
    }
  }
  return findings;
}

export function diagnosticMessage({ rule, kind, message }) {
  return `[${kind ? rule + "/" + kind : rule}] ${message}`;
}
