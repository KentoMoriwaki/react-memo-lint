# react-memo-lint

Finds memoization that React Compiler silently gave up on, and builds with the same Compiler that was checked. Diagnostics and docs are in Japanese. Unofficial; not affiliated with the React or Oxc teams.

React Compiler は、コンパイルに成功しても、hook をまたぐ値のメモ化を黙ってやめることがある。公式の lint は報告しない。このパッケージはそれを `dropped-memo` として報告し、手動メモをやめて Compiler に任せられるようにする。

- **Oxlint プラグイン**は、メモ化を断念した原因や再計算の候補をエディタと CI で報告する。React Hooks と Compiler の公式ルール、手動メモ・opt-out・抑制コメントの禁止、型を使う `flat-jsx-map` も含む。
- **Vite プラグイン**は、実際に変換するコードを検査する。コンパイル失敗、opt-out、対象漏れ、`dropped-memo`、React ルールや lint 全体の抑制コメントがあれば変換を止める。

Compiler は [react/compiler](https://github.com/react/compiler) に中間表現の出力 `reportMemoIr` を足した[この fork](https://github.com/KentoMoriwaki/react-compiler/tree/memo-ir) を同梱する。対応環境は macOS（arm64）と Linux（x64、glibc）、React 19、TypeScript 5.9〜6。

## 導入

[Releases](https://github.com/KentoMoriwaki/react-memo-lint/releases) の tarball の URL を devDependencies に書く。npm には公開していない。

リポジトリのルートに `react-memo.config.json` を置く。

```json
{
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

| 項目          | 内容                                                                                      |
| ------------- | ----------------------------------------------------------------------------------------- |
| `directories` | コンパイルと検査の対象（必須）                                                            |
| `tsconfig`    | 型情報に使う tsconfig。配列で複数指定できる。既定は `tsconfig.json`                       |
| `aliases`     | import の別名                                                                             |
| `contracts`   | ライブラリの hook の戻り値が安定か（[書き方](docs/memo-lint.md#no-contractlibrary-hook)） |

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

Oxlint は設定したディレクトリを lint する。診断の読み方と修正例は[報告ごとの直し方](docs/memo-lint.md)を参照。

Vite は設定したディレクトリ内で実際に変換する `.ts` と `.tsx` を検査する。TypeScript で見つけたコンポーネント・hook を Compiler の処理結果と照合し、対象漏れを `Unselected` として報告する。コンパイルが成功しても、同じ変換で得た中間表現から `dropped-memo` が見つかれば停止する。Oxlint のルール設定は Vite の検査に影響しない。

テストや Storybook 専用のファイルは、それぞれの Vite 設定でも `reactCompiler()` を有効にし、対象ディレクトリに含める。Vitest の SSR 変換や Storybook のビルドで読み込まれたときに検査される。どの環境でも読み込まれないファイルは Vite の検査対象外。

独自 CLI は廃止した。旧版から移行する場合は CI からその呼び出しを削除する。手動メモを外す前の検査は Oxlint の `react-memo/manual-memo` として既定で有効になる。

## 開発

```sh
npm ci
npm test
```

`npm test` は、`package.json` の `compiler` に固定した Compiler を fork の Release から取得し、ハッシュを確かめて `compiler/` に置く。Rust は要らない。

- **リリース**: `package.json` の版を上げて main に入れ、同じ版の `v*` タグを push する。GitHub Actions が macOS と Linux でテストし、Compiler を同梱した tarball を Release に置く。
- **Compiler の更新**: [fork](https://github.com/KentoMoriwaki/react-compiler/tree/memo-ir) の `memo-ir` ブランチに本家の変更を取り込み、`memo-ir-v*` タグで Release を作ってから、ここの URL とハッシュを更新する。
