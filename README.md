# react-memo-lint

Finds memoization that React Compiler silently gave up on, and builds with the same Compiler that was checked. Diagnostics and docs are in Japanese. Unofficial; not affiliated with the React or Oxc teams.

**React のコードを書く前に**、インストールした版の[短いガイド](docs/writing-react.md)（`node_modules/react-memo-lint/docs/writing-react.md`）を読む。

React Compiler は、コンパイルに成功しても、hook をまたぐ値のメモ化を黙ってやめることがある。公式の lint は報告しない。このパッケージはそれを `no-dropped-memoization` として報告し、消失を防ぐ修正を案内する。どちらの設定でも普段は計算や関数をそのまま書く。既にメモ化されている箇所は、再計算の条件が広いだけなら報告しない。

| `manualMemoization` | `useMemo` / `useCallback` | 消失した計算に専用のキャッシュが必要なとき                                       |
| ------------------- | ------------------------- | -------------------------------------------------------------------------------- |
| `selective`（既定） | 必要な場合に許可          | `--fix` が値を `useMemo`、関数を `useCallback` で包む                            |
| `forbid`            | 禁止                      | lint が入力と比較条件を報告。書き手が `"use memo"` 付きの custom hook を設計する |

> **どちらも手で直す前に `npx oxlint --fix` を実行する。** 続けて `npx oxlint` で再検査し、残った報告だけを手で直す。先に宣言を移すと再計算の条件が広いまま報告が消えることがある。[同じ例を両設定で直した結果](docs/selective-memo.md#消失の修正候補をどう比べるか)

- **Oxlint プラグイン**は、メモ化を断念した原因や再計算の候補をエディタと CI で報告する。React Hooks と Compiler の公式ルール、手動メモの検査、opt-out・抑制コメントの禁止、型を使う `no-unstable-jsx-map-props` も含む。
- **Vite プラグイン**は、実際に変換するコードを検査する。Compiler が報告した失敗や opt-out、`no-dropped-memoization`、React ルールや lint 全体の抑制コメントがあれば変換を止める。ビルド時にはコンパイル対象の漏れも検査する。

Compiler は [react/compiler](https://github.com/react/compiler) に中間表現の出力 `reportMemoIr` を足した[この fork](https://github.com/KentoMoriwaki/react-compiler/tree/memo-ir) を同梱する。対応環境は macOS（arm64）と Linux（x64、glibc）、React 19、TypeScript 7.1 以上 8 未満。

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

## 導入

[Releases](https://github.com/KentoMoriwaki/react-memo-lint/releases) の tarball の URL を devDependencies に書く。npm には公開していない。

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

## CI と検査範囲

```sh
npx oxlint
npx vite build
```

Oxlint と Vite は設定したディレクトリ内の `.ts`、`.tsx`、`.mts`、`.cts` を対象とし、宣言ファイル（`.d.ts`、`.d.mts`、`.d.cts`）を除く。Oxlint のルール設定は Vite の検査に影響しない。

- **Oxlint** はファイルごとにコンパイル候補を Compiler の処理結果と照合し、対象漏れを `require-compilation` として報告する。hook 名や大文字で始まる名前の関数は、JSX や hook 呼び出しがなくても候補になる。[直す順番と手順](docs/selective-memo.md#直す順番)も参照。
- **Vite の変換時**は、実際に変換したコードのコンパイル失敗や、中間表現から検出した `no-dropped-memoization` などをその場で報告する。開発サーバー（`serve`）では HMR や Vitest の SSR 変換を含め、TypeScript を使った対象漏れの照合は行わない。
- **Vite のビルド時**（`build`）は、さらに `buildEnd` で環境ごとに対象漏れを一括照合する。先行プラグインの変更を含む入力から tsconfig ごとに TypeScript Program を一度だけ作り、別ファイルから JSX で参照される関数も調べる。対象漏れがあれば `Unselected` としてビルドを止める。

テストや Storybook 専用のファイルは、それぞれの Vite 設定でも `reactCompiler()` を有効にし、対象ディレクトリに含める。Storybook のビルドでも対象漏れを検査できる。どの環境でも読み込まれないファイルは Vite の検査対象外。

## ルールの設定と移行

両設定とも、宣言の移動や既存の hook 呼び出しと計算の分離を再コンパイルで検証し、同じ狭さで直せる場合に自動修正する。**`forbid` の `--fix` は custom hook を作らない。** 移動だけでは条件が広がる場合は消失の報告を残す。書き手（AI を含む）が意味のまとまりとテストのしやすさを考え、切り出す範囲と名前を決める。[検証方法と手で直す場合の手順](docs/selective-memo.md)を参照。

生成 JS が変わらず安全に外せる手動メモも、両設定で削除する。`selective` では残す手動メモの依存を検査し、`forbid` では残った手動メモ自体を報告する。`React.memo` の禁止、Compiler の最適化の見送りや対象漏れの検査は共通。

両設定で [`no-effect-derived-dependencies`](docs/memo-lint.md#no-effect-derived-dependencies) が既定のエラー。レンダー中に計算した参照や Effect 専用に組み立てた文字列は、Effect の中で計算し、元の値を依存配列に書く。`find` などで移動すると余計に同期する場合は[参照をメモ化する](docs/selective-memo.md#effect-の依存配列)。真偽値・数値の計算、`trim()`、表示にも使う文字列は外に残せる。

**Effect が依存する参照を `useMemo` / `useCallback` で作るときは、途中の依存配列にも同じ規則が適用される。** 例えば `[query]` の Effect で `query` が `ids` に依存するなら、[`ids` の計算を中に移すか、`ids` もメモ化する](docs/memo-lint.md#effect-に届くメモの依存配列)。Effect に届かないメモの比較条件が広いだけでは、このルールは報告しない。

`reactMemoLint()` は React Hooks・Compiler 由来のルールと[独自ルール](docs/memo-lint.md)をまとめて設定する。同じルールを別のプラグインでも有効にしている場合は重複を外す。公式由来のルールは元の名前を使い、独自ルールは `no-*`（禁止）か `require-*`（必須）で始まる。設定の名前空間はすべて `react-memo/`。

`react-memo/require-hook-destructuring` は、`useState` などの戻り値を宣言時に分割するよう求める。例えば `const [count] = useState(0)` と書く。自作 hook も [`contracts`](docs/memo-lint.md#require-hook-contract) に `returns: "unstable"` と空でない `props` を指定すると対象になる。

`react-memo/no-unstable-hook-input` は、同じコンポーネント内で毎回変わる参照を hook に渡す箇所を報告する。例えば `items` が対象なら `useTrack(items)` や `useEffect(fn, [items])` はエラーになる。`<Child items={items} />` は許容する。自作 hook からその参照を返す場合は、呼び出し元と同じコンポーネントで使われるため報告する。[分割代入の規約との使い分け](docs/memo-lint.md#no-unstable-hook-input)も参照。

### v0.8.0 から v0.9.0 への更新

設定変更は不要。両プリセットで [`no-effect-derived-dependencies`](docs/memo-lint.md#no-effect-derived-dependencies) の検査を緩めた。

- **新たに許可** — `selectedId === id` などの真偽値、数値の計算、`query.trim()`、表示にも使う文字列はそのまま依存にできる。
- **引き続きエラー** — レンダー中に計算したオブジェクト・配列・関数（`find` で選んだオブジェクトも含む）や、Effect 専用に組み立てた文字列は直接依存にできない。

`devDependencies` の URL を [react-memo-lint-0.9.0.tgz](https://github.com/KentoMoriwaki/react-memo-lint/releases/download/v0.9.0/react-memo-lint-0.9.0.tgz) に変更し、依存関係をインストールしてロックファイルを更新する。`npx oxlint --fix` の差分を確認して `npx oxlint` で再検査し、残った報告は[手順 4.3](docs/memo-lint.md#no-effect-derived-dependencies)に沿って直す。

### v0.7.0 から v0.8.0 への更新

設定変更は不要。既定は引き続き `selective`。同じ入力とプリセットで旧版の報告が 0 件なら、`selective` に新しい検査はない。`forbid` では別名で import した Effect や `useInsertionEffect` の依存漏れが新たに報告される場合がある。

1. 更新前に `npx oxlint` の結果を控える。`devDependencies` の URL を [react-memo-lint-0.8.0.tgz](https://github.com/KentoMoriwaki/react-memo-lint/releases/download/v0.8.0/react-memo-lint-0.8.0.tgz) に変更し、依存関係をインストールしてロックファイルを更新する。
2. `npx oxlint` で警告も含めて差分を確認する。`forbid` でも [`no-wide-memo-scope`](docs/memo-scope.md) は既定無効になった。引き続き検査する場合は明示的に有効にする。[両設定の検査内容](docs/selective-memo.md#設定と移行)と[公開アプリでの比較](docs/repair-comparison.md)も参照。
3. メモ化の消失があれば、**両設定とも手で直す前に `npx oxlint --fix` を実行する。** 差分を確認し、エラーが残っても続けて `npx oxlint` で再検査する。[残った報告だけを手で直し](docs/selective-memo.md#直す順番)、型検査、テスト、ビルドを実行する。

### v0.6.1 以前からの設定変更

v0.7.0 以降は `manualMemoization` を省略すると `selective` になる。手動メモの禁止を続ける場合は、既存の `react-memo.config.json` に `"manualMemoization": "forbid"` を追加する。

```json
{
  "directories": ["src"],
  "manualMemoization": "forbid"
}
```

### v0.6.0 から v0.6.1 への更新

同梱の Compiler を [0.164.0](https://github.com/react/compiler/commit/1b0219680d63876a5254cb44dea15bc566f69f43)（`0.164.0-memo-ir.2`）に更新した。[分岐やループごとの解析状態のコピーを減らす修正](https://github.com/react/compiler/commit/1f659ca78d51a55893db7761dbe682ed40e50bdf)で、大きな関数のコンパイルが速くなる。`no-wide-memo-scope` でも、複数の修正候補をまとめて再コンパイルし、候補のある関数だけキャッシュを調べるようにした。

`devDependencies` の URL を [react-memo-lint-0.6.1.tgz](https://github.com/KentoMoriwaki/react-memo-lint/releases/download/v0.6.1/react-memo-lint-0.6.1.tgz) に変更し、ロックファイルを更新する。設定変更は不要。Compiler の更新で生成コードや診断が変わることがあるため、`npx oxlint` とビルドを再実行する。

### v0.5.1 から v0.6.0 への更新

v0.6.0 の `reactMemoLint()` では [`react-memo/no-wide-memo-scope`](docs/memo-scope.md) が既定でエラーになる。メモ化の範囲を狭められる箇所があると、これまで通っていた Oxlint や CI が更新後に失敗することがある。

1. `devDependencies` の URL を [react-memo-lint-0.6.0.tgz](https://github.com/KentoMoriwaki/react-memo-lint/releases/download/v0.6.0/react-memo-lint-0.6.0.tgz) に変更し、ロックファイルを更新する。
2. `npx oxlint` を実行し、[診断に表示される手順](docs/memo-lint.md)に沿って、警告を含めて第 1〜4 段の報告を 0 件にする。
3. 第 5 段の `no-wide-memo-scope` は `npx oxlint --fix` でまとめて自動修正できる。他のルールの修正も適用されるため、差分を確認する。
4. 自動修正後は整形が必要な場合がある。プロジェクトのフォーマッターで変更ファイルを整え、`npx oxlint` で再検査する。第 1〜4 段の報告が増えたら今回の修正を戻す。

### v0.5.0 から v0.5.1 への更新

Compiler がキャッシュした関数宣言が `analyzeSource` の `computations` から漏れる不具合を修正した。`devDependencies` の URL を [react-memo-lint-0.5.1.tgz](https://github.com/KentoMoriwaki/react-memo-lint/releases/download/v0.5.1/react-memo-lint-0.5.1.tgz) に変更し、ロックファイルを更新する。

### v0.4.0 から v0.5.0 への更新

`devDependencies` の URL を [react-memo-lint-0.5.0.tgz](https://github.com/KentoMoriwaki/react-memo-lint/releases/download/v0.5.0/react-memo-lint-0.5.0.tgz) に変更し、ロックファイルを更新する。既存の Oxlint と Vite の設定はそのまま使える。

### v0.3.1 から v0.4.0 への移行

1. `devDependencies` の `typescript` を `>=7.1 <8` に更新する。Oxlint と Vite のビルドは [TypeScript 7.1 のネイティブ API](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/) を使う。TypeScript 7.0 以前を使うプロジェクトでは、TypeScript 5.9〜6 と v0.3.1 の組み合わせを維持する。
2. `react-memo-lint` の URL を v0.4.0 の `react-memo-lint-0.4.0.tgz` に変更してロックファイルを更新する。TypeScript のプラットフォーム別バイナリが必要なため、インストール時は optional dependencies を有効にする。
3. `npx tsc --version` で 7.1 以上を確認し、`npx oxlint` と `npx vite build` を実行する。`react-memo.config.json` の変更は不要。既存の tsconfig に TypeScript 7 で廃止されたオプションがある場合は更新する。

### v0.3.0 から v0.3.1 への更新

`devDependencies` の URL を v0.3.1 の `react-memo-lint-0.3.1.tgz` に変更し、ロックファイルを更新する。設定変更は不要。開発中の対象漏れは Oxlint で確認し、ファイルをまたぐ参照も含めた最終確認には `vite build` を使う。

### v0.2.0 から v0.3.0 への移行

1. `devDependencies` の URL を v0.3.0 の `react-memo-lint-0.3.0.tgz` に変更し、ロックファイルを更新する。
2. v0.3.0 で独自 CLI を廃止したため、CI で `react-memo-lint check` を実行していた箇所を [Oxlint と Vite の検査](#ci-と検査範囲)に切り替える。テストや Storybook でしか読み込まないファイルは、それぞれの Vite 設定にも `reactCompiler()` を追加する。
3. `react-memo.config.json` は読み込み時に [JSON Schema](react-memo.schema.json) で検証される。設定エラーが出たら、表示された項目を修正する。
4. Oxlint でルールを上書きしている場合は、`react-memo/` の後ろを次のように変更する。

| 旧名                   | 新名                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------ |
| `compile`              | `require-compilation`（未選択）、`no-bailout`（コンパイル断念）、`no-compiler-opt-out`（明示的な除外） |
| `dropped-memo`         | `no-dropped-memoization`                                                                               |
| `unstable-hook-result` | `require-hook-destructuring`（分割代入）と `no-unstable-hook-input`（入力の検査）                      |
| `no-contract`          | `require-hook-contract`（警告）                                                                        |
| `flat-jsx-map`         | `no-unstable-jsx-map-props`                                                                            |
| `manual-memo`          | `no-manual-memoization` に統合                                                                         |

## 開発

```sh
npm ci
npm test
```

`npm run build` は `src/` の TypeScript を型チェックし、ESM と型定義を `dist/` に生成する。`npm test` と `npm pack` はどちらも先にこのビルドを実行する。

ビルド時に `package.json` の `compiler` に固定した Compiler を fork の Release から取得し、ハッシュを確かめて `compiler/` に置く。Rust は要らない。

- **リリース**: `package.json` の版を上げて main に入れ、同じ版の `v*` タグを push する。GitHub Actions が Linux でテストし、Compiler を同梱した tarball を Release に置く。
- **Compiler の更新**: [fork](https://github.com/KentoMoriwaki/react-compiler/tree/memo-ir) の `memo-ir` ブランチに本家の変更を取り込み、`memo-ir-v*` タグで Release を作ってから、ここの URL とハッシュを更新する。
