import type { Compilation } from "../compile.js";
import type { Project } from "../project.js";
import babel from "@babel/core";
import { explainDropped } from "../inspect.js";
import { suppressesReact } from "../suppression.js";
import { version } from "../version.js";
import { parserPluginsFor } from "./detector.js";
import { createMemoLint } from "./memo-lint.js";
import { replay } from "./replay.js";

const fixes: Record<string, string> = {
  "used-as-input": "必要な値だけを渡すか、子コンポーネントに処理を分けてください。",
  "forwarded-by-hook": "呼び出し元に返す値を、入力が同じなら参照も同じになる形にしてください。",
  "destructure-result": "宣言時に分割代入で必要な要素だけを取り出してください。",
  "rest-result": "残りの要素も個別に指定してください。",
  "unfrozen-across-hooks": "hook 同士の順序を保ち、値の計算を hook の後に移してください。",
  "unfrozen-hook-input": '計算を "use memo" 付きの hook に分け、戻り値を渡してください。',
  "ref-across-hooks": "ref と、それを直接使う処理を同じ hook に移してください。",
  "rest-param-across-hooks":
    "引数をそのまま受け取り、残りのプロパティを hook の後で取り出してください。",
  "hoisted-hook-value": "hook の戻り値を宣言してから、それを使う関数を定義してください。",
  "hoisted-declaration": "参照より先に宣言できるか、クロージャの位置を確認してください。",
  "use-in-expression": "条件を保ったまま use() の結果を変数に取り出してください。",
  "use-in-loop": "ループの処理を子コンポーネントに分け、そこで use() を呼んでください。",
};

// Both paths inspect the exact source and IR of one transform. Vite only needs
// the dropped scopes and suppression comments, not the other Oxlint rules.
export function analyze(
  filename: string,
  text: string,
  result: Compilation,
  project: Project | undefined,
  { vite = false } = {},
) {
  let ast: babel.types.File | undefined;
  const astFor = () =>
    (ast ??= babel.parseSync(text, {
      filename,
      babelrc: false,
      configFile: false,
      parserOpts: { plugins: parserPluginsFor(filename) },
    })!);
  const lint = createMemoLint({
    babel,
    contracts: project?.contracts,
    aliases: project?.aliases,
    compilerVersion: version,
  });
  replay(filename, result.events, lint.logger);
  const { findings } = lint.result({ files: vite ? [] : [filename], astFor });
  const dropped = findings.filter((f) => f.rule === "no-dropped-memoization");
  if (dropped.length) explainDropped(filename, text, astFor(), result, dropped);
  for (const finding of findings) {
    if (finding.kind && fixes[finding.kind]) finding.message += "\n" + fixes[finding.kind];
  }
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
  return findings;
}
