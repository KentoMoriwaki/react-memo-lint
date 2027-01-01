# react-memo-lint

React Compiler が hook をまたぐ計算のメモ化をやめた箇所と、Effect が余計に実行される原因になり得る依存を見つける Oxlint プラグインです。React・Oxc チームとは独立した非公式のツールです。

## ビルドを変えずに lint だけ試す

**Babel、Oxc、SWC の設定はそのまま**で、2 つのルールを警告として追加できます。どちらも自動修正しません。Vite プラグインや `react-memo.config.json` の追加は不要です。

対象は React 19 の TypeScript プロジェクトです。Node.js 22.18 以上、TypeScript 7.1 以上 8 未満、macOS（arm64）または Linux（x64、glibc）が必要です。Vite がインストール済みの場合は 8 以上が必要です。

### 1. インストール

[Releases](https://github.com/KentoMoriwaki/react-memo-lint/releases) から `reactMemoLintTrial` を含む版の `react-memo-lint-*.tgz` を 1 個、プロジェクトのルートに保存します。npm レジストリには公開していません。

> v0.9.1 以前にはこのプリセットがありません。リリース前に試す場合は、この README と同じ版の react-memo-lint のソースを取得し、そのルートで `npm ci`、`npm pack` を実行します。生成された `.tgz` を試すプロジェクトのルートにコピーしてください。

```sh
npm install -D oxlint@1.99.0 typescript@7.1.2 ./react-memo-lint-*.tgz
```

### 2. プロジェクトのルートに `oxlint.config.mts` を置く

```ts
import { defineConfig } from "oxlint";
import { reactMemoLintTrial } from "react-memo-lint";

export default defineConfig({
  overrides: [reactMemoLintTrial()],
});
```

既存の設定があれば、import と `overrides` の要素を追加します。既定では `src` 以下の `.ts`、`.tsx`、`.mts`、`.cts` が対象で、宣言ファイルは除きます。対象が別の場所なら `reactMemoLintTrial({ directories: ["app", "components"] })` のように指定します。

### 3. 自分のコードを検査する

`src` の部分は検査したいディレクトリやファイルに合わせてください。

```sh
npx oxlint src
```

- **`react-memo/no-effect-derived-dependencies`** は、レンダー中に作った配列などを Effect の依存に使うと警告します。ソースと TypeScript の型情報で判定し、ビルドの Compiler には依存しません。専用設定がない場合は既定の型設定で解析します。実際に再取得が起きるかは、依存の変化と Effect の処理を確認してください。
- **`react-memo/no-dropped-memoization`** は、同梱の Compiler が hook を含む単位のメモ化を断念すると警告します。キャッシュが残っていて、再計算の条件が広いだけなら警告しません。

<a id="cart-total"></a>

<details>
<summary>動作確認用の例 — 価格の取得が止まらなくなる場合</summary>

次のコードを `src/CartTotal.tsx` に保存して `npx oxlint src/CartTotal.tsx` を実行します。`./api` がなくても試せるように、末尾に各商品の価格を 100 円として返す `fetchPrices` を置いています。再取得が続く例なので、画面には組み込まず lint だけ実行してください。

```tsx
import { useEffect, useState } from "react";

type Prices = Record<number, number>;

export function CartTotal({ items }: { items: { id: number }[] }) {
  const [prices, setPrices] = useState<Prices>({});
  const ids = items.map((item) => item.id);
  const total = ids.reduce((sum, id) => sum + (prices[id] ?? 0), 0);

  useEffect(() => {
    fetchPrices(ids).then(setPrices);
  }, [ids]);

  return <p>合計 {total}円</p>;
}

async function fetchPrices(ids: number[]): Promise<Prices> {
  return Object.fromEntries(ids.map((id) => [id, 100]));
}
```

依存配列の `ids` に `no-effect-derived-dependencies` が出ます。同梱の Compiler は `ids` と `total` を一緒にキャッシュします。`fetchPrices` が毎回新しいオブジェクトを返すため、`prices` の更新で `ids` も作り直され、再取得が続きます。[取得用の ID を Effect 内で作り、依存を `[items]` にする](docs/memo-lint.md#no-effect-derived-dependencies)と、価格の更新だけでは再取得しません。

元の例で `const ids = …` を `useState` の前に移して再検査すると、メモ化が消え、`no-dropped-memoization` も出ます。

</details>

### ビルドとどこまで一致するか

試用時は実際のビルドを検査しません。**警告がなくても、ビルドでメモ化される保証はありません。** コンパイル対象からの漏れや関数全体のコンパイル断念も、この 2 ルールでは検査しません。

公開アプリ 5 件のコードを React 19 向けに変換し、3 版すべてで追えた 308 箇所の呼び出しを比較しました。同梱版（Oxc 0.164.0 ベース）でキャッシュされた 210 箇所と、消失の報告対象に含まれた 76 箇所の結果です。

| ビルド側                            | 同梱版だけにキャッシュあり | 消失を報告したがビルド側にキャッシュあり |
| ----------------------------------- | -------------------------: | ---------------------------------------: |
| `oxc-transform-react@0.164.0`       |                    0 / 210 |                                   0 / 76 |
| `babel-plugin-react-compiler@1.0.0` |                    4 / 210 |                                   3 / 76 |
| `@swc/core@1.16.32`                 |                    0 / 210 |                                   3 / 76 |

残る 22 箇所は同梱版でもキャッシュがなく、消失の報告対象外でした。比較はキャッシュの有無に限り、再計算の条件やアプリの動作は含みません。版、設定、変換前の入力が変わると結果も変わり得ます。

## lint とビルドで同じ Compiler を使う

実際に変換するコードでメモ化の消失やコンパイルの失敗を検査し、問題があればビルドを止めたい場合はこちらを使います。上のインストール後、Oxlint の `reactMemoLintTrial()` を `reactMemoLint()` に置き換え、Vite での React Compiler の変換を同梱プラグインに一本化します。

- **Oxlint プラグイン**は、メモ化を断念した原因や再計算の候補をエディタと CI で報告する。React Hooks と Compiler の公式ルール、手動メモの検査、opt-out・抑制コメントの禁止、型を使う `no-unstable-jsx-map-props` も含む。
- **Vite プラグイン**は、実際に変換するコードを検査する。Compiler が報告した失敗や opt-out、`no-dropped-memoization`、React ルールや lint 全体の抑制コメントがあれば変換を止める。ビルド時にはコンパイル対象の漏れも検査する。

Compiler は [react/compiler](https://github.com/react/compiler) に中間表現の出力 `reportMemoIr` を足した[この fork](https://github.com/KentoMoriwaki/react-compiler/tree/memo-ir) を同梱する。

リポジトリのルートに `react-memo.config.json` を置く。

```json
{
  "$schema": "./node_modules/react-memo-lint/react-memo.schema.json",
  "directories": ["src"],
  "tsconfig": "tsconfig.json",
  "aliases": { "@/": "src/" },
  "contracts": {
    "react-router#useParams": {
      "returns": "unstable",
      "props": { "*": { "returns": "stable" } }
    }
  }
}
```

`$schema` はエディタで補完や入力チェックを使うための任意の指定。省略しても Oxlint と Vite は設定の読み込み時に[同じスキーマ](react-memo.schema.json)で検証する。例えば `returns` に `"unstabel"` と書くと、該当する設定の位置と指定できる値を表示して停止する。

| 項目                | 内容                                                                                        |
| ------------------- | ------------------------------------------------------------------------------------------- |
| `directories`       | コンパイルと検査の対象（必須）                                                              |
| `manualMemoization` | [`"selective"`](docs/selective-memo.md)（既定）または `"forbid"`（手動メモを禁止）          |
| `tsconfig`          | 型情報に使う tsconfig。配列で複数指定できる。既定は `tsconfig.json`                         |
| `aliases`           | import の別名                                                                               |
| `contracts`         | ライブラリや自作 hook の戻り値が安定か（[書き方](docs/memo-lint.md#require-hook-contract)） |

引数なしの `npx oxlint` や `npx oxlint --fix` では、Oxlint のほかのルールが依存パッケージやビルド出力まで検査することがある。プロジェクトの `.gitignore` に `node_modules/` と `dist/` を含めるか、`npx oxlint src` のように対象を指定する。

```ts
// oxlint.config.mts（Vite+ では vite.config.ts の lint）
import { defineConfig } from "oxlint";
import { reactMemoLint } from "react-memo-lint";

export default defineConfig({
  overrides: [reactMemoLint()],
});
```

```ts
// vite.config.ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { reactCompiler } from "react-memo-lint/vite";

export default defineConfig({ plugins: [reactCompiler(), react()] });
```

Compiler は型も取り除く。Storybook の props 表のように型を読むプラグインがあれば、その後ろに `reactCompiler()` を置く。

### CI と検査範囲

```sh
npx oxlint
npx vite build
```

Oxlint と Vite は設定したディレクトリ内の `.ts`、`.tsx`、`.mts`、`.cts` を対象とし、宣言ファイル（`.d.ts`、`.d.mts`、`.d.cts`）を除く。Oxlint のルール設定は Vite の検査に影響しない。

- **Oxlint** はファイルごとにコンパイル候補を Compiler の処理結果と照合し、対象漏れを `require-compilation` として報告する。hook 名や大文字で始まる名前の関数は、JSX や hook 呼び出しがなくても候補になる。[直す順番と手順](docs/selective-memo.md#直す順番)も参照。
- **Vite の変換時**は、実際に変換したコードのコンパイル失敗や、中間表現から検出した `no-dropped-memoization` などをその場で報告する。開発サーバー（`serve`）では HMR や Vitest の SSR 変換を含め、TypeScript を使った対象漏れの照合は行わない。
- **Vite のビルド時**（`build`）は、さらに `buildEnd` で環境ごとに対象漏れを一括照合する。先行プラグインの変更を含む入力から tsconfig ごとに TypeScript Program を一度だけ作り、別ファイルから JSX で参照される関数も調べる。対象漏れがあれば `Unselected` としてビルドを止める。

テストや Storybook 専用のファイルは、それぞれの Vite 設定でも `reactCompiler()` を有効にし、対象ディレクトリに含める。Storybook のビルドでも対象漏れを検査できる。どの環境でも読み込まれないファイルは Vite の検査対象外。

### 同梱版でのルールと修正

**React のコードを書く前に**、インストールした版の[短いガイド](docs/writing-react.md)（`node_modules/react-memo-lint/docs/writing-react.md`）を読む。

| `manualMemoization` | `useMemo` / `useCallback` | 消失した計算に専用のキャッシュが必要なとき                                       |
| ------------------- | ------------------------- | -------------------------------------------------------------------------------- |
| `selective`（既定） | 必要な場合に許可          | `--fix` が値を `useMemo`、関数を `useCallback` で包む                            |
| `forbid`            | 禁止                      | lint が入力と比較条件を報告。書き手が `"use memo"` 付きの custom hook を設計する |

> **どちらも手で直す前に `npx oxlint --fix` を実行する。** 続けて `npx oxlint` で再検査し、残った報告だけを手で直す。先に宣言を移すと再計算の条件が広いまま報告が消えることがある。[同じ例を両設定で直した結果](docs/selective-memo.md#消失の修正候補をどう比べるか)

両設定とも、宣言の移動や既存の hook 呼び出しと計算の分離を再コンパイルで検証し、同じ狭さで直せる場合に自動修正する。**`forbid` の `--fix` は custom hook を作らない。** 移動だけでは条件が広がる場合は消失の報告を残す。書き手（AI を含む）が意味のまとまりとテストのしやすさを考え、切り出す範囲と名前を決める。[検証方法と手で直す場合の手順](docs/selective-memo.md)を参照。

生成 JS が変わらず安全に外せる手動メモも、両設定で削除する。`selective` では残す手動メモの依存を検査し、`forbid` では残った手動メモ自体を報告する。`React.memo` の禁止、Compiler の最適化の見送りや対象漏れの検査は共通。

**Effect・`useMemo`・`useCallback` では、計算は中で行い、依存配列には元の値を書く。** レンダー中に計算したオブジェクト・配列・関数を直接依存にすると、両設定で [`no-effect-derived-dependencies`](docs/memo-lint.md#no-effect-derived-dependencies) のエラーになる。Effect がない場合も検査する。

例えば `items` から作った `ids` を `useMemo` で使うなら、[`ids` の計算を中に移して `[items]` にする](docs/memo-lint.md#手動メモの依存配列)。ほかでも同じ参照が必要な場合や、`find` などで移動すると余計に同期する場合は[その参照もメモ化する](docs/selective-memo.md#依存配列)。真偽値・数値・通常の文字列は外に残せる。[比較用やその処理専用に組み立てた文字列](docs/memo-lint.md#依存に使う文字列)は元の値に戻す。

お試し用の `reactMemoLintTrial()` でも、Effect・`useMemo`・`useCallback` の依存配列を同じ基準で検査し、警告する。`--fix` を付けても、このプリセットはコードを変更しない。

`reactMemoLint()` は React Hooks・Compiler 由来のルールと[独自ルール](docs/memo-lint.md)をまとめて設定する。同じルールを別のプラグインでも有効にしている場合は重複を外す。公式由来のルールは元の名前を使い、独自ルールは `no-*`（禁止）か `require-*`（必須）で始まる。設定の名前空間はすべて `react-memo/`。

`react-memo/require-hook-destructuring` は、`useState` などの戻り値を宣言時に分割するよう求める。例えば `const [count] = useState(0)` と書く。自作 hook も [`contracts`](docs/memo-lint.md#require-hook-contract) に `returns: "unstable"` と空でない `props` を指定すると対象になる。

`react-memo/no-unstable-hook-input` は、同じコンポーネント内で毎回変わる参照を hook に渡す箇所を報告する。例えば `items` が対象なら `useTrack(items)` や `useEffect(fn, [items])` はエラーになる。`<Child items={items} />` は許容する。自作 hook からその参照を返す場合は、呼び出し元と同じコンポーネントで使われるため報告する。[分割代入の規約との使い分け](docs/memo-lint.md#no-unstable-hook-input)も参照。

## ファイル単体の解析 API

v0.5.0 から使える `react-memo-lint/analysis` は、プロジェクト設定を読み込まずに、指定した原文を同梱の Compiler で変換する。消失時は両設定に共通の修正手順を案内する。

```ts
import { analyzeSource } from "react-memo-lint/analysis";

const result = analyzeSource(filename, source);
if (result.status === "ok") {
  for (const fn of result.functions) {
    if (fn.status === "compiled") console.log(fn.start, fn.dropped, fn.computations);
  }
}
```

`functions` は Compiler が結果を返した関数のみ。開始位置は UTF-16 のオフセットで、行番号は 1 始まり、列は 0 始まり。成功時の `dropped` は `no-dropped-memoization` の診断ごとのルール名、報告位置、メッセージ全文。`computations` は生成コードのキャッシュ条件と対応付けられた計算のみを含む。どちらも解析不能なら `null`。プロジェクト全体の対象漏れは引き続き Vite プラグインで検査する。

## 旧版からの更新

[バージョンごとの移行手順](docs/migration.md)を参照。

## 開発

```sh
npm ci
npm test
```

`npm run build` は `src/` の TypeScript を型チェックし、ESM と型定義を `dist/` に生成する。`npm test` と `npm pack` はどちらも先にこのビルドを実行する。

ビルド時に `package.json` の `compiler` に固定した Compiler を fork の Release から取得し、ハッシュを確かめて `compiler/` に置く。Rust は要らない。

- **リリース**: `package.json` の版を上げて main に入れ、同じ版の `v*` タグを push する。GitHub Actions が Linux でテストし、Compiler を同梱した tarball を Release に置く。
- **Compiler の更新**: [fork](https://github.com/KentoMoriwaki/react-compiler/tree/memo-ir) の `memo-ir` ブランチに本家の変更を取り込み、`memo-ir-v*` タグで Release を作ってから、ここの URL とハッシュを更新する。
