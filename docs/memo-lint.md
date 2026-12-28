# memo-lint の報告ごとの直し方

Oxlint に表示されたルール名で下の表を引く。例えば `react-memo(no-dropped-memoization)` は、設定ファイルでは `react-memo/no-dropped-memoization` と書く。

`no-dropped-memoization` の診断には、生成コードと元の変数を対応付けられる場合に、入力またはキャッシュの比較条件と、再計算の候補を表示する。例えば `files → rects（L14）` は、14 行目で `rects` が `files` に依存していることを示す。実行時に値が変わるかどうかや、子コンポーネントが再描画されるかどうかは確定しない。

| ルール                                                              | 調べること                                       |
| ------------------------------------------------------------------- | ------------------------------------------------ |
| [no-dropped-memoization](#no-dropped-memoization)                   | hook をまたいでキャッシュが失われた原因          |
| [no-merged-primitive-memoization](#no-merged-primitive-memoization) | プリミティブの変換で分けられるキャッシュ（任意） |
| [require-compilation](#require-compilation)                         | コンパイル対象に選ばれなかった関数               |
| [no-bailout](#no-bailout)                                           | Compiler が関数のコンパイルを断念した原因        |
| [require-hook-destructuring](#require-hook-destructuring)           | 不安定な配列・オブジェクトの宣言時の分割代入     |
| [no-unstable-hook-input](#no-unstable-hook-input)                   | 同じコンポーネント内で hook に渡す不安定な参照   |
| [require-hook-contract](#require-hook-contract)                     | 外部 hook の戻り値の契約                         |
| [no-manual-memoization](#no-manual-memoization)                     | 手動メモの禁止と、外すときの注意点               |
| [no-compiler-opt-out](#no-compiler-opt-out)                         | Compiler を無効にするディレクティブ              |
| [no-lint-suppression](#no-lint-suppression)                         | React ルールや lint 全体の抑制                   |
| [no-effect-derived-dependencies](#no-effect-derived-dependencies)   | レンダー中に計算した effect の依存値             |
| [no-unstable-jsx-map-props](#no-unstable-jsx-map-props)             | map 内の JSX の入れ子と新しい参照                |

既定で有効な独自ルールは `require-hook-contract` のみ警告、ほかはエラー。

## no-dropped-memoization

Compiler は、後で書き換えられる可能性のある値について、生成から使用までをまとめてキャッシュしようとする。その範囲に hook 呼び出しがあると、コンパイルに成功してもキャッシュを諦めることがある。報告に出た値、間の hook、最後に値を使う処理を順に見る。

<a id="unfrozen-across-hooks"></a>

### 値を作ってから使うまでに、依存しない hook がある

間の hook はその値に依存していない。hook 同士の順序を保って、値の計算を hook の後に移す。hook が読む宣言は呼び出しより前に置く。

<a id="unfrozen-hook-input"></a>

### 間の hook がその値に依存している

間の hook がその値を使う。計算を `"use memo"` 付きの hook に分けて戻り値を使う。意味があり、一緒に更新され、入出力をテストしやすい単位でまとめる。必要な入力だけを渡し、オブジェクトで受けるときは引数で分割代入する。

```tsx
function useVisibleEntries(entries: Entry[], collapsed: Set<string>): Entry[] {
  "use memo";
  return visibleEntries(entries, collapsed);
}
```

<a id="ref-across-hooks"></a>

### ref を使う処理が hook をまたいでいる

報告の呼び出し経路を末尾までたどり、ref とそれを直接使う処理を同じ hook に移す。呼び出し側は hook が返す関数を使う。`.current` の操作はイベント処理か effect で行う。

<a id="rest-param-across-hooks"></a>

### 引数の残りのプロパティを hook の後で使っている

引数の `{ render, ...props }` をいったん 1 つの引数で受ける。残りのオブジェクトを作る分割代入は hook 呼び出しの後に移す。

<a id="hoisted-hook-value"></a>

### hook の戻り値を宣言より前のクロージャで参照している

setter などの戻り値を使うクロージャより前に、値を宣言する hook を置く。関連する宣言はまとめて移す。

<a id="hoisted-declaration"></a>

### 宣言の前に値を参照している

宣言より先にその値を参照するクロージャがある。宣言までにクロージャを使わないならクロージャを後ろに移す。先に使うなら宣言を前に移す。

<a id="use-in-expression"></a>

### 式の途中に use() がある

条件付きで `use()` を呼ぶ場合は条件を保ったまま結果を変数に取り出し、後続の計算を別の式にする。

<a id="use-in-loop"></a>

### ループ内で use() を呼んでいる

ループの 1 回分を子コンポーネントに分け、その中で `use()` を呼ぶ。

<a id="unexplained"></a>

### メモ化を断念した原因が不明

lint が原因を特定できていない。報告と対象関数のコードを添えて保守者に相談する。

## no-merged-primitive-memoization

既定では無効。Oxlint で計算のまとまりを調べるときに有効にする。

```ts
reactMemoLint({ rules: { "react-memo/no-merged-primitive-memoization": "warn" } });
```

例えば `fmt` が必ず文字列を返す場合、次の `calc` の引数で `String(key)` を試す。実際に再コンパイルして、元は共通だった `[a, b]` から `key` の条件が `[a]` に減り、両方に別々のキャッシュが残る場合に報告する。

```tsx
const key = fmt(a);
const x = calc(key, b); // 候補は calc(String(key), b)
```

- 同じ関数で、呼び出し結果を受けた `const` を別の呼び出しに直接渡し、結果を変数に代入するか `return` する形を調べる。hook 呼び出しは除く。
- tsconfig の `strictNullChecks` または `strict` が有効で、初期化式と引数の型が同じ `string`、`boolean`、`number` のとき、それぞれ `String`、`Boolean`、`Number` を試す。リテラル型や `null` を含む型、組み込み名が隠れている場合は見送る。
- 同じ呼び出しでキャッシュを共有する候補はまとめて試す。すべての候補で元の比較条件の一部が外れ、対象関数で変更前後とも `no-dropped-memoization` が 0 件のときに限る。解析に必要な情報が欠けていれば報告しない。
- 候補のあるファイルを追加で解析し、対象の呼び出しごとに再コンパイルする。自動修正はしない。実際の値が型と一致するか、節約できる計算に見合うかを確認する。[生成コードの例と実行回数](primitive-cache.md)も参照。

## require-compilation

Oxlint と Vite のビルドは TypeScript で候補を広めに拾い、各関数の開始位置を実際の Compiler の処理結果と照合する。Compiler が結果を返さなかった候補を、Oxlint は `require-compilation`、Vite は `Unselected` として報告する。

- `use`、`useData` のような hook 名や、大文字で始まるコンポーネント名の関数は、本体の内容にかかわらず候補にする。入れ子の関数、オブジェクトのプロパティやメソッド、別名での公開も調べる。
- `const View = preview ? () => <A /> : () => <B />` では両方の関数を個別に照合する。`??`、`||`、`&&` でも式の値になり得る関数を調べる。対象から漏れる場合は、各コンポーネントをトップレベルの名前付き関数として宣言し、条件式ではその名前を使う。
- JSX のタグとして使われる関数や、内部で hook を呼ぶ関数も候補になる。例えば `<views.empty />` の実装が `() => null` でも検査する。
- Oxlint は編集中のファイル内で報告する。Vite のビルドでは、参照元と定義元の両方を同じ環境で変換した場合に、ファイルをまたぐ JSX 参照も `buildEnd` で照合する。開発サーバーではこのルールの照合を行わない。実行時に生成される関数など、静的に定義を特定できないものは検出しきれない。

Compiler が成功を返した関数はキャッシュ枠が 0 個でもこのルールを通る。コンパイル断念は [no-bailout](#no-bailout)、明示的な除外は [no-compiler-opt-out](#no-compiler-opt-out) が報告する。

関数式に `satisfies` や `as` を付けると、Compiler が変数名から hook やコンポーネントを認識できないことがある。型を変数側に付けるか、名前付きの関数として宣言する。型注釈に変える場合は、推論される型が変わらないかも確認する。

```diff
- const useData = (() => useOther()) satisfies DataHook;
+ const useData: DataHook = () => useOther();
```

<a id="hook-not-compiled"></a>

### コンパイルされていない hook

通常の計算用関数なら hook と紛らわしい名前を変える。hook としてコンパイルする必要があれば、モジュール直下で宣言し、本体の先頭に `"use memo"` を書く。

<a id="not-selected"></a>

### コンパイル対象に選ばれなかった関数

診断に出た関数の宣言位置を確認する。コンポーネントは大文字、hook は `use` で始まる名前を付け、モジュール直下で宣言する。オブジェクトのプロパティやラッパーには宣言した関数を渡す。匿名の default export にも名前を付ける。大文字で始まる通常の関数も検査されるので、コンポーネント以外の関数には小文字で始まる名前を使う。

## no-bailout

Compiler が対象に選んだ関数のコンパイルを断念すると報告する。例えば props を書き換えると、公式の `immutability` が書き換えを指摘し、`no-bailout` がそのために関数のコンパイルを断念したことを伝える。両ルールは独立しており、片方を無効にしてももう片方は有効なまま。

<a id="incompatible-library"></a>

### 互換性のないライブラリ

react-hook-form の `watch()` は `useWatch({ control, name })` に置き換える。TanStack Table や TanStack Virtual は使わない。互換性のない API を hook で包んでも解決しない。

<a id="ref-passed-to-function"></a>

### 関数に渡した ref

ref を受け取る処理を専用の hook にまとめ、呼び出し先で render 中に `.current` を読み書きしていないか確認する。

<a id="ref-in-render"></a>

### レンダー中の ref へのアクセス

`.current` の読み書きをイベント処理か effect に移す。初期化だけなら、未初期化時に限って純粋に生成する。

<a id="unrecognized-ref"></a>

### ref と認識されない props

ref を受け取る引数には `draggingRef` のように末尾に `Ref` を付ける。通常のデータなら書き換えず新しい値を作る。

<a id="frozen-value-mutated"></a>

### 変更できない値の書き換え

props、hook の引数や戻り値、hook や JSX に渡した値は変更しない。変更箇所までコピーして次の値を作る。

<a id="unsupported-syntax"></a>

### 未対応の構文

診断に出た構文に応じて直す。

| 種類                | 直し方                                     |
| ------------------- | ------------------------------------------ |
| `object-accessor`   | getter や setter を値かメソッドにする      |
| `class-in-function` | クラス宣言をモジュール直下に移す           |
| `try-value-block`   | 例外処理を通常の関数に切り出し、結果を返す |

<a id="used-before-declaration"></a>

### 宣言前の参照

[宣言とクロージャの順序](#hoisted-declaration)を直す。直接参照する場合は宣言を先に置く。

<a id="memo-extra-dependency"></a>

### 余分な依存

本体が読まない依存で何を起こしたかったか確認する。外部との同期は effect の依存に、要素の作り直しは `key` に明示してから手動メモを外す。

<a id="memo-missing-dependency"></a>

### 足りない依存

古い値を使い続ける意図がないか確認する。依存を補って最新値を使う挙動を確かめ、手動メモを外す。

<a id="memo-not-preserved"></a>

### 手動メモと推論した依存の不一致

推論された依存と指定された依存を比べ、上の 2 項目に従って過不足を解消する。

<a id="compiler-error"></a>

### その他のコンパイルエラー

Compiler の診断と対象箇所を確認する。計算と副作用を分け、原因が分からなければ診断を添えて相談する。

## require-hook-destructuring

<a id="destructure-result"></a>

### 戻り値を受け取る宣言で分割する

`useState`、`useReducer`、`useTransition`、`useActionState`、`useOptimistic` は毎回新しい配列を返す。戻り値を変数に丸ごと保持すると、その配列を依存に使ったときにキャッシュが効かない。後で要素だけを使う場合も、宣言時に必要な要素を取り出す。

```tsx
// エラーは pair の宣言位置に出る
const pair = useState(0);
return <Counter count={pair[0]} />;
```

```tsx
const [count] = useState(0);
return <Counter count={count} />;
```

`contracts` で `returns: "unstable"` と空でない `props` を指定した hook にも同じルールを適用する。戻り値をそのまま渡す、直接 `useSession().user` と読む、後の行で分割する書き方も対象。戻り値を使わない `useSession();` は対象外。オブジェクトのメソッドを取り出すときは、メソッドが `this` に依存していないかも確認する。

<a id="rest-result"></a>

### 残りの要素をまとめている

`const { user, ...rest } = useSession()` の `rest` は毎回新しいオブジェクトになる。配列でも同様に、使う要素を個別に指定する。

## no-unstable-hook-input

同じコンポーネント内の hook は、コンポーネントが自身の state を更新すると再実行される。入力の参照が変わるたびに state を更新する hook に、毎回新しい参照を渡すと、更新が繰り返されることがある。ルールはその入力を報告する。実際に無限ループが起きるかどうかは判定しない。

<a id="used-as-input"></a>

### hook の引数や依存配列に渡している

例えば `useItems` に `returns: "unstable"` を指定し、要素ごとの契約がない場合を考える。

```tsx
const items = useItems();
useTrack(items); // エラー
useEffect(() => log(items), [items]); // 依存配列の items がエラー
return <Child items={items} />; // 許容
```

子の state 更新だけでは親の `useItems()` は再実行されない。親が再レンダーしたときに子の props が変わることはある。件数だけが必要なら `useTrack(items.length)` のように必要な値を渡す。Effect の依存配列から必要な依存を削除しない。

同じ参照を別名で使ったり、配列やオブジェクトに入れて取り出したりする場合も検査する。取り出す位置は、コード上で特定できるプロパティ名や添字で追う。

```tsx
const data = { items, id };
useTrack(data.items); // エラー。useItems() の戻り値そのもの
useTrack(data.id); // 許容
useCount(data.items.length); // 許容。件数だけを渡している
return <Child items={data.items} />; // 許容
```

- `props` の契約がない場合は、戻り値の参照が hook に渡る箇所を検査する。JSX の props やコールバック内の読み取りは対象外。
- `props` の契約がある場合は、まず [require-hook-destructuring](#require-hook-destructuring) が宣言を検査する。分割せずに受け取った場合は宣言の違反だけを報告する。分割した要素のうち、明示的に `unstable` と指定された要素は引き続き入力を検査する。

<a id="forwarded-by-hook"></a>

### 自作 hook から不安定な参照を返している

`function useList() { return useItems(); }` のように参照を返すと、呼び出し元のコンポーネントに毎回新しい参照が渡る。呼び出し元での使い方が分からなくても、定義側で報告する。必要な値だけを返すか、値を使う処理を子コンポーネントに移す。自作 hook が `<Child items={items} />` を返す場合、`items` を子の props に渡す箇所は報告しない。

## require-hook-contract

<a id="library-hook"></a>

### 外部 hook と自作 hook の契約を追加する

外部 hook の契約がない場合は警告する。アプリ内の hook は契約を省略できる。例えば `import { useSession } from "@/hooks/useSession"` に対して、次のように指定すると `const { user, logout } = useSession()` のような分割代入を求める。

```json
{
  "contracts": {
    "@/hooks/useSession#useSession": {
      "returns": "unstable",
      "props": {
        "user": { "returns": "stable" },
        "logout": { "returns": "stable" }
      }
    }
  }
}
```

キーには import 文のパスとエクスポート名を使う。同じファイルを `./useSession` からも読み込む場合は `./useSession#useSession` を別途指定する。同一ファイルで定義した hook には適用されない。契約は Oxlint の判定に使われ、Compiler の出力には影響しない。

外部 hook についてはインストール済みの実装を確認し、報告されたキーで `react-memo.config.json` の `contracts` に契約を追加する。ライブラリ更新時にも見直す。

| `returns`  | 契約                                                                         |
| ---------- | ---------------------------------------------------------------------------- |
| `stable`   | 入力が同じなら参照も同じ                                                     |
| `unstable` | 毎回新しい値を返す。個々の要素に保証があれば `props` に契約を書く            |
| `args`     | `args` に列挙した引数に依存する。先頭は 0。lint は依存の伝播までは検査しない |

`props` の各要素にも同じ形式を使う。`returns` が `"args"` のときだけ `args` が必須で、`[0, 2]` のように 0 以上の整数を 1 つ以上指定する。`reason` には診断に表示する理由を書ける。

## no-manual-memoization

`useMemo`、`useCallback`、`React.memo` は外して Compiler に任せる。呼び出しごとに 1 件報告し、次のケースでは具体的な注意点を表示する。呼び出しがない import や再エクスポートも削除する。

### マウント中の状態を useMemo で保持している

マウント中保持する値は `useState(() => createValue())` で初期化する。初期化関数は繰り返し実行されても外部に変更を残さないようにする。外部への登録や解放は effect で行う。

### React.memo に比較関数を渡している

比較関数がどの props をどう比較しているか確認する。不要な props を渡さない形に整理し、表示とイベント処理の挙動を確認してから `memo` を外す。

## no-compiler-opt-out

ファイルや関数の先頭にある `"use no memo"` と `"use no forget"` を削除し、コンパイル失敗の原因を直す。

## no-lint-suppression

React のルールや全ルールを無効にするコメントを削除する。無関係なルールだけを抑制する場合は対象のルール名を指定する。

## no-effect-derived-dependencies

依存配列には props、state、安定した hook の戻り値か、そのプロパティを直接指定する。このルールは依存値の作り方を調べる。hook の戻り値の安定性は [no-unstable-hook-input](#no-unstable-hook-input) が検査する。effect だけで必要な計算は effect の中に移す。

## no-unstable-jsx-map-props

リスト内で props を毎回作り直すことを防ぐための規約。hook の入力の検査とは独立している。`map` からは単一の JSX 要素を返す。入れ子の JSX や新しいオブジェクト・関数を作る処理は子コンポーネントに移し、既存の参照かプリミティブ値を渡す。

## 判断に迷ったら

同じ報告が 2 回直しても残る、値をそのまま返す hook にしかならない、画面の挙動が変わる、Rules of React に反する、契約や意図が分からない場合は、対象コードと報告を添えて相談する。
