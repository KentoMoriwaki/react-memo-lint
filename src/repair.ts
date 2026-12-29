// Keep the same order in docs/memo-lint.md. Removing suppressions can reveal
// any other rule, and adding a contract can require destructuring at many sites.
const steps = {
  "no-lint-suppression": "1.1",
  "no-manual-memoization": "1.2",
  "no-compiler-opt-out": "1.3",
  "require-hook-contract": "1.4",
  "require-hook-destructuring": "1.5",
  "no-bailout": "2.1",
  "require-compilation": "2.2",
  "no-dropped-memoization": "3",
  "no-unstable-hook-input": "4.1",
  "no-effect-derived-dependencies": "4.2",
  "no-unstable-jsx-map-props": "4.3",
  "no-wide-memo-scope": "5",
};

export type RepairRule = keyof typeof steps;

const primitive =
  "まず値と型を保てる場合だけ、宣言で String()・Number()・Boolean() を試してください。undefined・null は分岐で残し、リテラル型は as で戻します。";
const declaration =
  "宣言まで使わないクロージャは宣言の後に移し、先に使う場合は宣言を前に移してください。";

const hookDeclaration =
  "hook の順序を保ち、宣言後にしか使わない関数は宣言の後に移してください。先の hook に渡す onError などが後の値を読む場合は、その値を使う処理だけを宣言後の関数に移せるか確認してください。";

const fixes: Record<string, string> = {
  "library-hook":
    "実装を確認し、示されたキーで react-memo.config.json の contracts に契約を追加してください。",
  "destructure-result": "宣言時に分割代入で必要な要素だけを取り出してください。",
  "rest-result": "残りの要素も個別に指定してください。",
  "hook-not-compiled":
    '通常の関数なら hook 名を避けてください。hook ならまず関数式の型指定を確認し、必要ならモジュール直下で宣言して先頭に "use memo" を書いてください。',
  "not-selected":
    "まず関数式の型指定を確認し、必要なら役割に合った名前でモジュール直下に宣言してください。",
  "incompatible-library": "互換性のない API を置き換えてください。hook で包んでも解決しません。",
  "ref-passed-to-function": "ref とその操作を専用の hook にまとめてください。",
  "ref-in-render": "初期化以外の読み書きをイベント処理か effect に移してください。",
  "unrecognized-ref":
    "ref なら引数名の末尾に Ref を付け、通常のデータならコピーを変更してください。",
  "unsupported-syntax": "指摘された構文に対応する書き換えを確認してください。",
  "used-before-declaration": "直接参照なら宣言を先に置いてください。" + declaration,
  "memo-extra-dependency": "余分な依存で意図した動作を確認してから手動メモを外してください。",
  "memo-missing-dependency": "依存を補って最新値を使う挙動を確認してから手動メモを外してください。",
  "memo-not-preserved": "推論された依存と指定した依存の過不足を確認してください。",
  "compiler-error": "Compiler の診断箇所で計算と副作用を分け、原因不明なら相談してください。",
  "frozen-value-mutated": "変更箇所までコピーして新しい値を作ってください。",
  "ref-across-hooks": "ref と、それを直接使う処理を同じ hook に移してください。",
  "use-in-expression": "条件を保ったまま use() の結果を変数に取り出してください。",
  "use-in-loop": "ループの処理を子コンポーネントに分け、そこで use() を呼んでください。",
  "hoisted-hook-value": hookDeclaration,
  "hoisted-declaration": declaration,
  "unfrozen-across-hooks":
    primitive +
    "変換できないか報告が残る場合は参照を確認し、hook が使う宣言は前に残してください。関連する計算のうち、hook が使わない計算だけをまとめて最後にまたいだ hook の後に移してください。",
  "unfrozen-hook-input":
    primitive +
    '変換できないか報告が残る場合は参照を確認し、hook が使わない計算は後に移してください。hook が値や派生値を使い、移せない場合だけ計算を "use memo" 付きの hook に分けてください。',
  "rest-param-across-hooks":
    "引数をそのまま受け取り、残りのプロパティを hook の後で取り出してください。",
  unexplained:
    "報告範囲の ref・use()、宣言前の参照、hook をまたぐ値を順に確認し、原因が分からなければ相談してください。",
  "used-as-input":
    "まず必要な値だけを渡し、参照全体が必要なら処理を子コンポーネントに移してください。",
  "forwarded-by-hook":
    "まず必要な値だけを返し、参照全体が必要なら処理を子コンポーネントに移してください。",
};

const selectiveFixes: Record<string, string> = {
  "ref-across-hooks":
    "ref の作成と ref を操作するイベント処理を専用の hook に集め、呼び出し側には必要なハンドラだけを返してください。ref.current は依存に入れません。",
  unexplained:
    "報告範囲の hook は単独で呼び出し、既定値の選択や加工はその後に分けてください。引数の rest は必要な項目だけに絞り、まだ残る場合は計算と表示を子コンポーネントに分けてください。",
  "memo-extra-dependency": "余分な依存を除き、意図した挙動を確認してください。",
  "memo-missing-dependency": "依存を補い、最新値を使う挙動を確認してください。",
  "unfrozen-across-hooks":
    "自動修正案がない場合は、描画に依存しない純粋な計算をコンポーネントの外に出すか、計算と利用箇所を別の hook や子コンポーネントにまとめてください。",
  "unfrozen-hook-input":
    "自動修正案がない場合は、hook に渡す値を絞るか、計算を専用の hook に切り出してください。",
};

export const fixFirst =
  "手で直す前に `npx oxlint --fix` を実行し、続けて `npx oxlint` で再検査してください。残った報告だけを手で直してください。";

export const fixDroppedFirst =
  fixFirst + "\n先に宣言を移すと、再計算の条件が広いまま報告が消えることがあります。";

export function withRepair(rule: RepairRule, message: string, kind?: string, selective = false) {
  const fix = kind && ((selective && selectiveFixes[kind]) || fixes[kind]);
  // Start at the rule so the stage order and recheck instructions are visible.
  const guide =
    "node_modules/react-memo-lint/docs/" +
    (selective && (rule === "no-dropped-memoization" || kind?.startsWith("memo-"))
      ? "selective-memo.md"
      : "memo-lint.md#" + rule);
  const detail = fix ? message + "\n" + fix : message;
  const action = selective && rule === "no-dropped-memoization" ? "詳しい手順" : "修正前に読む";
  return `${detail}\n[手順 ${steps[rule]}] ${action} → ${guide}`;
}
