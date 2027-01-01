# 旧版からの移行

同梱の Compiler を使っているプロジェクト向けの更新手順です。

## v0.8.0 から v0.9.0 への更新

設定変更は不要。両プリセットで [`no-effect-derived-dependencies`](memo-lint.md#no-effect-derived-dependencies) の検査を緩めた。

- **新たに許可** — `selectedId === id` などの真偽値、数値の計算、`query.trim()`、表示にも使う文字列はそのまま依存にできる。
- **引き続きエラー** — レンダー中に計算したオブジェクト・配列・関数（`find` で選んだオブジェクトも含む）や、Effect 専用に組み立てた文字列は直接依存にできない。

`devDependencies` の URL を [react-memo-lint-0.9.0.tgz](https://github.com/KentoMoriwaki/react-memo-lint/releases/download/v0.9.0/react-memo-lint-0.9.0.tgz) に変更し、依存関係をインストールしてロックファイルを更新する。`npx oxlint --fix` の差分を確認して `npx oxlint` で再検査し、残った報告は[手順 4.3](memo-lint.md#no-effect-derived-dependencies)に沿って直す。

## v0.7.0 から v0.8.0 への更新

設定変更は不要。既定は引き続き `selective`。同じ入力とプリセットで旧版の報告が 0 件なら、`selective` に新しい検査はない。`forbid` では別名で import した Effect や `useInsertionEffect` の依存漏れが新たに報告される場合がある。

1. 更新前に `npx oxlint` の結果を控える。`devDependencies` の URL を [react-memo-lint-0.8.0.tgz](https://github.com/KentoMoriwaki/react-memo-lint/releases/download/v0.8.0/react-memo-lint-0.8.0.tgz) に変更し、依存関係をインストールしてロックファイルを更新する。
2. `npx oxlint` で警告も含めて差分を確認する。`forbid` でも [`no-wide-memo-scope`](memo-scope.md) は既定無効になった。引き続き検査する場合は明示的に有効にする。[両設定の検査内容](selective-memo.md#設定と移行)と[公開アプリでの比較](repair-comparison.md)も参照。
3. メモ化の消失があれば、**両設定とも手で直す前に `npx oxlint --fix` を実行する。** 差分を確認し、エラーが残っても続けて `npx oxlint` で再検査する。[残った報告だけを手で直し](selective-memo.md#直す順番)、型検査、テスト、ビルドを実行する。

## v0.6.1 以前からの設定変更

v0.7.0 以降は `manualMemoization` を省略すると `selective` になる。手動メモの禁止を続ける場合は、既存の `react-memo.config.json` に `"manualMemoization": "forbid"` を追加する。

```json
{
  "directories": ["src"],
  "manualMemoization": "forbid"
}
```

## v0.6.0 から v0.6.1 への更新

同梱の Compiler を [0.164.0](https://github.com/react/compiler/commit/1b0219680d63876a5254cb44dea15bc566f69f43)（`0.164.0-memo-ir.2`）に更新した。[分岐やループごとの解析状態のコピーを減らす修正](https://github.com/react/compiler/commit/1f659ca78d51a55893db7761dbe682ed40e50bdf)で、大きな関数のコンパイルが速くなる。`no-wide-memo-scope` でも、複数の修正候補をまとめて再コンパイルし、候補のある関数だけキャッシュを調べるようにした。

`devDependencies` の URL を [react-memo-lint-0.6.1.tgz](https://github.com/KentoMoriwaki/react-memo-lint/releases/download/v0.6.1/react-memo-lint-0.6.1.tgz) に変更し、ロックファイルを更新する。設定変更は不要。Compiler の更新で生成コードや診断が変わることがあるため、`npx oxlint` とビルドを再実行する。

## v0.5.1 から v0.6.0 への更新

v0.6.0 の `reactMemoLint()` では [`react-memo/no-wide-memo-scope`](memo-scope.md) が既定でエラーになる。メモ化の範囲を狭められる箇所があると、これまで通っていた Oxlint や CI が更新後に失敗することがある。

1. `devDependencies` の URL を [react-memo-lint-0.6.0.tgz](https://github.com/KentoMoriwaki/react-memo-lint/releases/download/v0.6.0/react-memo-lint-0.6.0.tgz) に変更し、ロックファイルを更新する。
2. `npx oxlint` を実行し、[診断に表示される手順](memo-lint.md)に沿って、警告を含めて第 1〜4 段の報告を 0 件にする。
3. 第 5 段の `no-wide-memo-scope` は `npx oxlint --fix` でまとめて自動修正できる。他のルールの修正も適用されるため、差分を確認する。
4. 自動修正後は整形が必要な場合がある。プロジェクトのフォーマッターで変更ファイルを整え、`npx oxlint` で再検査する。第 1〜4 段の報告が増えたら今回の修正を戻す。

## v0.5.0 から v0.5.1 への更新

Compiler がキャッシュした関数宣言が `analyzeSource` の `computations` から漏れる不具合を修正した。`devDependencies` の URL を [react-memo-lint-0.5.1.tgz](https://github.com/KentoMoriwaki/react-memo-lint/releases/download/v0.5.1/react-memo-lint-0.5.1.tgz) に変更し、ロックファイルを更新する。

## v0.4.0 から v0.5.0 への更新

`devDependencies` の URL を [react-memo-lint-0.5.0.tgz](https://github.com/KentoMoriwaki/react-memo-lint/releases/download/v0.5.0/react-memo-lint-0.5.0.tgz) に変更し、ロックファイルを更新する。既存の Oxlint と Vite の設定はそのまま使える。

## v0.3.1 から v0.4.0 への移行

1. `devDependencies` の `typescript` を `>=7.1 <8` に更新する。Oxlint と Vite のビルドは [TypeScript 7.1 のネイティブ API](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/) を使う。TypeScript 7.0 以前を使うプロジェクトでは、TypeScript 5.9〜6 と v0.3.1 の組み合わせを維持する。
2. `react-memo-lint` の URL を v0.4.0 の `react-memo-lint-0.4.0.tgz` に変更してロックファイルを更新する。TypeScript のプラットフォーム別バイナリが必要なため、インストール時は optional dependencies を有効にする。
3. `npx tsc --version` で 7.1 以上を確認し、`npx oxlint` と `npx vite build` を実行する。`react-memo.config.json` の変更は不要。既存の tsconfig に TypeScript 7 で廃止されたオプションがある場合は更新する。

## v0.3.0 から v0.3.1 への更新

`devDependencies` の URL を v0.3.1 の `react-memo-lint-0.3.1.tgz` に変更し、ロックファイルを更新する。設定変更は不要。開発中の対象漏れは Oxlint で確認し、ファイルをまたぐ参照も含めた最終確認には `vite build` を使う。

## v0.2.0 から v0.3.0 への移行

1. `devDependencies` の URL を v0.3.0 の `react-memo-lint-0.3.0.tgz` に変更し、ロックファイルを更新する。
2. v0.3.0 で独自 CLI を廃止したため、CI で `react-memo-lint check` を実行していた箇所を [Oxlint と Vite の検査](../README.md#ci-と検査範囲)に切り替える。テストや Storybook でしか読み込まないファイルは、それぞれの Vite 設定にも `reactCompiler()` を追加する。
3. `react-memo.config.json` は読み込み時に [JSON Schema](../react-memo.schema.json) で検証される。設定エラーが出たら、表示された項目を修正する。
4. Oxlint でルールを上書きしている場合は、`react-memo/` の後ろを次のように変更する。

| 旧名                   | 新名                                                                                                   |
| ---------------------- | ------------------------------------------------------------------------------------------------------ |
| `compile`              | `require-compilation`（未選択）、`no-bailout`（コンパイル断念）、`no-compiler-opt-out`（明示的な除外） |
| `dropped-memo`         | `no-dropped-memoization`                                                                               |
| `unstable-hook-result` | `require-hook-destructuring`（分割代入）と `no-unstable-hook-input`（入力の検査）                      |
| `no-contract`          | `require-hook-contract`（警告）                                                                        |
| `flat-jsx-map`         | `no-unstable-jsx-map-props`                                                                            |
| `manual-memo`          | `no-manual-memoization` に統合                                                                         |
