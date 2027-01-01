# memo-lint の報告を直す順番

両設定とも、まず [`npx oxlint --fix` と再検査](selective-memo.md#直す順番)を実行する。以下は残った報告の直し方。第 5 段は性能調査のために明示的に有効にした場合だけ使う。

**警告も含めて 1 → 2 → 3 → 4 の順で直す。同じ段の報告はまとめて直してよい。ただし、第 3 段で宣言前の参照を先に直すよう案内された単位は、その参照を直して再検査する。修正後に再検査し、上の段の報告が増えたらその変更を戻す。**

| 手順 | 報告                                                              | 最初にすること                                                    |
| ---- | ----------------------------------------------------------------- | ----------------------------------------------------------------- |
| 1.1  | [no-lint-suppression](#no-lint-suppression)                       | 検査を隠すコメントを外す                                          |
| 1.2  | [no-manual-memoization](#no-manual-memoization)                   | 値を保持する期間・依存・比較関数の意図を確認して手動メモを外す    |
| 1.3  | [no-compiler-opt-out](#no-compiler-opt-out)                       | opt-out を外す                                                    |
| 1.4  | [require-hook-contract](#require-hook-contract)                   | 実装を確認して契約を書く（既定は警告）                            |
| 1.5  | [require-hook-destructuring](#require-hook-destructuring)         | hook の戻り値を宣言時に分割する                                   |
| 2.1  | [no-bailout](#no-bailout)                                         | Compiler が断念した原因を直す                                     |
| 2.2  | [require-compilation](#require-compilation)                       | 選ばれなかった関数の役割・名前・宣言位置を確認する                |
| 3    | [no-dropped-memoization](#no-dropped-memoization)                 | リンク先の判定表でメモ化が消えた原因を上から調べる                |
| 4.1  | [no-unstable-hook-input](#no-unstable-hook-input)                 | hook が必要とする値に絞る                                         |
| 4.2  | [no-unstable-jsx-map-props](#no-unstable-jsx-map-props)           | map の 1 件分を子コンポーネントに移す                             |
| 4.3  | [no-effect-derived-dependencies](#no-effect-derived-dependencies) | Effect・`useMemo`・`useCallback` の中で計算し、元の値を依存にする |
| 5    | [no-wide-memo-scope](#no-wide-memo-scope)                         | 第 1〜4 段が 0 件になったら `--fix` でまとめて適用する            |

## 段ごとの進め方

1. Oxlint で報告が残る一番上の段から始める。番号の整数部分が段を表す。例えば 1.4 と 1.5 は同じ第 1 段なので、契約の追加と呼び出し側の分割代入を一緒に直せる。
2. 挙動と型を保って修正し、再検査する。第 4 段を直して第 3 段が増えたら、総数が減っていても今回の変更を戻す。同じ段や下の段に新しく現れた報告は、再検査の結果から段の順に直す。
3. 安全な案が尽きたら[相談して止める](#判断に迷ったら)。抑制、検査範囲の縮小、根拠のない契約で件数を減らさない。
4. 最後に対象全体の Oxlint、型検査、テスト、Vite ビルドを確認する。ビルドで初めて見つかった報告も同じ段の順で直す。検査の失敗や中断を 0 件に数えない。すべて通り、報告が 0 件なら終了する。追加の最適化を探さない。

番号は独自ルールに付く。公式ルールも同じ原因を指す場合は一緒に直す。公式ルールだけが残ったらその診断に従い、修正後は再検査する。Vite の `CompileSkip` は 1.3、`CompileError`・`PipelineError` は 2.1、`Unselected` は 2.2 に対応する。

## no-lint-suppression

> [第 1 段](#段ごとの進め方)の規約から直す。同じ段はまとめて直してよい。再検査で第 1 段が 0 件になったら第 2 段へ進む。

React のルールや全ルールを無効にするコメントを削除する。無関係なルールだけを抑制する場合は対象のルール名を指定する。

## no-manual-memoization

> [第 1 段](#段ごとの進め方)の規約から直す。同じ段はまとめて直してよい。再検査で第 1 段が 0 件になったら第 2 段へ進む。

既定の `selective` では `React.memo` だけがこのルールの対象。`forbid` では `useMemo`、`useCallback` も外して Compiler に任せる。[安全に外せる手動メモ](selective-memo.md#余分な手動メモを外す条件)には自動修正が付く。呼び出しごとに 1 件報告し、次のケースでは具体的な注意点を表示する。使わなくなった import や再エクスポートも同時に削除する。依存の過不足も報告されている場合は、外す前に[その意図を確認する](#memo-not-preserved)。

ほかの hook の依存に使う手動メモを外すときは、[使う側への移動か、共有する計算の切り出し](#no-effect-derived-dependencies)も一緒に行う。

### マウント中の状態を useMemo で保持している

マウント中保持する値は `useState(() => createValue())` で初期化する。初期化関数は繰り返し実行されても外部に変更を残さないようにする。外部への登録や解放は effect で行う。

### React.memo に比較関数を渡している

比較関数がどの props をどう比較しているか確認する。不要な props を渡さない形に整理し、表示とイベント処理の挙動を確認してから `memo` を外す。

## no-compiler-opt-out

> [第 1 段](#段ごとの進め方)の規約から直す。同じ段はまとめて直してよい。再検査で第 1 段が 0 件になったら第 2 段へ進む。

ファイルや関数の先頭にある `"use no memo"` と `"use no forget"` を削除し、コンパイル失敗の原因を直す。

## require-hook-contract

> [第 1 段](#段ごとの進め方)の規約から直す。同じ段はまとめて直してよい。再検査で第 1 段が 0 件になったら第 2 段へ進む。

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

## require-hook-destructuring

> [第 1 段](#段ごとの進め方)の規約から直す。同じ段はまとめて直してよい。再検査で第 1 段が 0 件になったら第 2 段へ進む。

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

## no-bailout

> 第 1 段が 0 件なら、[第 2 段](#段ごとの進め方)はまとめて直してよい。修正後に再検査し、第 1 段の報告が増えたら戻す。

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

本体が読まない依存で何を起こしたかったか確認する。外部との同期は effect の依存に、要素の作り直しは `key` に明示し、余分な依存を除く。`forbid` では手動メモも外す。

<a id="memo-missing-dependency"></a>

### 足りない依存

古い値を使い続ける意図がないか確認する。依存を補って最新値を使う挙動を確かめる。`forbid` では手動メモも外す。

<a id="memo-not-preserved"></a>

### 手動メモと推論した依存の不一致

推論された依存と指定された依存を比べ、上の 2 項目に従って過不足を解消する。

<a id="compiler-error"></a>

### その他のコンパイルエラー

Compiler の診断と対象箇所を確認する。計算と副作用を分け、原因が分からなければ診断を添えて相談する。

## require-compilation

> 第 1 段が 0 件なら、[第 2 段](#段ごとの進め方)はまとめて直してよい。修正後に再検査し、第 1 段の報告が増えたら戻す。

Oxlint と Vite のビルドは TypeScript で候補を広めに拾い、各関数の開始位置を実際の Compiler の処理結果と照合する。Compiler が結果を返さなかった候補を、Oxlint は `require-compilation`、Vite は `Unselected` として報告する。

- `use`、`useData` のような hook 名や、大文字で始まるコンポーネント名の関数は、本体の内容にかかわらず候補にする。入れ子の関数、オブジェクトのプロパティやメソッド、別名での公開も調べる。
- `const View = preview ? () => <A /> : () => <B />` では両方の関数を個別に照合する。`??`、`||`、`&&` でも式の値になり得る関数を調べる。対象から漏れる場合は、各コンポーネントをトップレベルの名前付き関数として宣言し、条件式ではその名前を使う。
- JSX のタグとして使われる関数や、内部で hook を呼ぶ関数も候補になる。例えば `<views.empty />` の実装が `() => null` でも検査する。
- Oxlint は編集中のファイル内で報告する。Vite のビルドでは、参照元と定義元の両方を同じ環境で変換した場合に、ファイルをまたぐ JSX 参照も `buildEnd` で照合する。開発サーバーではこのルールの照合を行わない。実行時に生成される関数など、静的に定義を特定できないものは検出しきれない。

Compiler が成功を返した関数はキャッシュ枠が 0 個でもこのルールを通る。コンパイル断念は [no-bailout](#no-bailout)、明示的な除外は [no-compiler-opt-out](#no-compiler-opt-out) が報告する。

関数式に `satisfies` や `as` を付けると、Compiler が変数名から hook やコンポーネントを認識できないことがある。推論される型を保てるなら型を変数側に付ける。保てない場合は名前付きの関数として宣言する。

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

## no-dropped-memoization

> 第 1〜2 段が 0 件なら、[第 3 段](#段ごとの進め方)はまとめて直してよい。修正後に再検査し、第 1〜2 段の報告が増えたら戻す。

宣言を移す前に [`npx oxlint --fix` と再検査](selective-memo.md#直す順番)を実行する。両設定で[再計算の条件を比較](selective-memo.md#消失の修正候補をどう比べるか)する。以下は残った消失に使う。**`forbid` で独立したメモ化の比較条件が示されたら、広い宣言移動は避ける。** [必要な入力とテストする単位](selective-memo.md#切り出す範囲を決める)を考えて書き手が custom hook を設計する。自動では切り出さない。

Compiler は、後で書き換えられる可能性のある値を生成から使用までまとめてキャッシュしようとする。その範囲に hook があると、コンパイルに成功してもキャッシュを諦めることがある。同じ単位で宣言前の参照とほかの原因が報告されたら、先に宣言前の参照を直して再検査する。それだけで他の報告も消えることがある。残った報告ごとに**上から最初に当てはまる行**を選ぶ。

| 順  | 条件                                                                                          | 修正                                                                                        |
| --- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 1   | [ref](#ref-across-hooks) や `use()`（[ループ](#use-in-loop)・[式](#use-in-expression)）が原因 | ref と操作をまとめる。ループは子に分け、式では `use()` の結果を取り出す                     |
| 2   | [hook の戻り値](#hoisted-hook-value)や[他の宣言](#hoisted-declaration)を宣言前に参照          | 宣言とクロージャの順を直す                                                                  |
| 3   | 間の hook が[その値を使わない](#unfrozen-across-hooks)うえ、条件が広がらない                  | hook に不要な計算だけをまとめて後に移す。[引数の残り](#rest-param-across-hooks)もそこで作る |
| 4   | 移動で条件が広がるか、間の hook が[その値に直接・間接に依存する](#unfrozen-hook-input)        | 入力を絞り、必要な計算を専用の hook に切り出す                                              |

[原因不明](#unexplained)なら推測で切り出さない。診断に出る入力・比較条件や `files → rects（L14）` は、14 行目の `rects` が `files` に依存するなど、再計算の候補を示す。実行時に値が変わるか、子が再描画されるかは確定しない。

<a id="ref-across-hooks"></a>

### ref を使う処理が hook をまたいでいる

報告の呼び出し経路を末尾までたどり、ref とそれを直接使う処理を同じ hook に移す。呼び出し側は hook が返す関数を使う。`.current` の操作はイベント処理か effect で行う。

<a id="use-in-loop"></a>

### ループ内で use() を呼んでいる

ループの 1 回分を子コンポーネントに分け、その中で `use()` を呼ぶ。

<a id="use-in-expression"></a>

### 式の途中に use() がある

条件付きで `use()` を呼ぶ場合は条件を保ったまま結果を変数に取り出し、後続の計算を別の式にする。

<a id="hoisted-hook-value"></a>

### hook の戻り値を宣言より前のクロージャで参照している

setter などの戻り値を使うクロージャを、宣言する hook の後に移す。先の hook に渡すクロージャが後の hook の値を読む場合は、hook の順序を保ち、その値を使う処理だけを宣言後の関数に移す。[エラー処理を移す例](selective-memo.md#callback-before-declaration)は手動メモ禁止の設定でも使える。

<a id="hoisted-declaration"></a>

### 宣言の前に値を参照している

宣言より先にその値を参照するクロージャがある。宣言までにクロージャを使わないならクロージャを後ろに移す。先に使うなら宣言を前に移す。

<a id="unfrozen-across-hooks"></a>

### 間の hook が報告された値を使わない

間の hook の引数・依存配列・コールバックから参照をたどる。`unfrozen-across-hooks` は対象の値への依存を lint が確認できなかった場合に出る。条件分岐など、追いきれない参照もあるのでコードで確かめる。

診断で移動による条件の広がりが示されたら、[入力と切り出しの範囲](selective-memo.md#切り出す範囲を決める)を先に検討する。移動できる場合は hook が使う宣言をその前に残す。報告された値と関連する計算のうち、hook が使わないものだけを、最後にまたいだ hook の後へまとめて移す。hook 同士の順序や計算同士の依存順を保ち、副作用や例外の順が変わる移動はしない。

例えば `useEffect` が読むのは `label` だけなら、`label` の計算を残して `parts` と `rows` を移せる。

```diff
- const parts = split(text);
- const rows = arrange(parts);
  const label = format(title);
  useEffect(() => { publish(label); });
+ const parts = split(text);
+ const rows = arrange(parts);
  return renderRows(parts, rows);
```

<a id="rest-param-across-hooks"></a>

### 引数の残りのプロパティを hook の後で使っている

引数の `{ render, ...props }` をいったん 1 つの引数で受ける。残りのオブジェクトを作る分割代入は hook 呼び出しの後に移す。

<a id="unfrozen-hook-input"></a>

### 間の hook がその値に依存している

`unfrozen-hook-input` では、診断にある hook の引数から報告された値まで参照をたどる。後で宣言した別の値を使うだけなら、[hook が使わない計算をまとめて後に移す](#unfrozen-across-hooks)。

その値や派生値を hook が実際に使う場合は、必要な入力だけに絞る。計算を分ける場合は、 `"use memo"` 付きの hook に分けて戻り値を使う。意味があり、一緒に更新され、入出力をテストしやすい単位でまとめる。必要な入力だけを渡し、オブジェクトで受けるときは引数で分割代入する。

```tsx
function useVisibleEntries(entries: Entry[], collapsed: Set<string>): Entry[] {
  "use memo";
  return visibleEntries(entries, collapsed);
}
```

新しい hook をまたぐ計算が残ったら、その hook が使わない計算も後に移して再検査する。

<a id="unexplained"></a>

### メモ化を断念した原因が不明

決まった修正はない。報告範囲を判定表の順で見直す。根拠のある修正が見つからない場合は、対象関数・報告・試した変更を添えて相談する。

## no-unstable-hook-input

> 第 1〜3 段が 0 件なら、[第 4 段](#段ごとの進め方)はまとめて直してよい。修正後に再検査し、第 1〜3 段の報告が増えたら戻す。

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

子の state 更新だけでは親の `useItems()` は再実行されない。親が再レンダーしたときに子の props が変わることはある。まず必要な値に絞る。件数だけが必要なら `useTrack(items.length)` のように必要な値を渡す。参照全体が必要なら処理を子コンポーネントに移す。Effect の依存配列から必要な依存を削除しない。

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

`function useList() { return useItems(); }` のように参照を返すと、呼び出し元のコンポーネントに毎回新しい参照が渡る。呼び出し元での使い方が分からなくても、定義側で報告する。まず必要な値だけを返す。参照全体が必要なら、値を使う処理を子コンポーネントに移す。自作 hook が `<Child items={items} />` を返す場合、`items` を子の props に渡す箇所は報告しない。

## no-unstable-jsx-map-props

> 第 1〜3 段が 0 件なら、[第 4 段](#段ごとの進め方)はまとめて直してよい。修正後に再検査し、第 1〜3 段の報告が増えたら戻す。

リスト内で props を毎回作り直すことを防ぐための規約。hook の入力の検査とは独立している。`map` からは単一の JSX 要素を返す。入れ子の JSX や新しいオブジェクト・関数を作る処理は子コンポーネントに移し、既存の参照かプリミティブ値を渡す。

## no-effect-derived-dependencies

> 第 1〜3 段が 0 件なら、[第 4 段](#段ごとの進め方)はまとめて直してよい。修正後に再検査し、第 1〜3 段の報告が増えたら戻す。

両設定の Oxlint で既定のエラー。React の `useEffect`、`useLayoutEffect`、`useInsertionEffect` と、[`useMemo`、`useCallback`](#手動メモの依存配列) を検査する。依存配列はその場で書き、各要素を展開せずに列挙する。依存配列を省略した Effect は対象外。

**依存配列には Effect が読む props・state・関数などのリアクティブな値を書く。** 実行回数を絞るために依存を省かない。まず計算を Effect の中に移す。

例えば [README の `CartTotal`](../README.md#cart-total) では、レンダー中に作った `ids` を取得と合計金額の計算に使っている。Compiler が `ids` と `total` を一緒にキャッシュすると、価格の更新で `ids` が作り直され、次の取得が始まる。現在のキャッシュ条件や setter の有無にかかわらず検査する。

README の `CartTotal` 関数だけを次のように置き換える。合計は `items` から直接計算し、取得用の `ids` は Effect 内で作る。`fetchPrices` はモジュール直下の関数なので、依存は `[items]` だけになる。

```tsx
export function CartTotal({ items }: { items: { id: number }[] }) {
  const [prices, setPrices] = useState<Prices>({});
  const total = items.reduce((sum, item) => sum + (prices[item.id] ?? 0), 0);

  useEffect(() => {
    const ids = items.map((item) => item.id);
    fetchPrices(ids).then(setPrices);
  }, [items]);

  return <p>合計 {total}円</p>;
}
```

一方、一覧の取得や接続を始めて停止関数を返す `start` を props で受け取る場合は、`start` も依存に含める。

```tsx
useEffect(() => {
  const ids = items.map((item) => item.id);
  return start(ids);
}, [items, start]);
```

### 依存に使う参照

props、state、hook の戻り値、固定のプロパティ、これらの別名は使える。手動メモの戻り値は[その依存配列](#手動メモの依存配列)も確認する。レンダー中に計算したオブジェクト・配列・関数はエラー。`find`、`at`、`Map.get`、変数を使った添字、参照を選ぶ条件式にも同じ規則を適用する。戻り値の型が分からない通常の関数も報告する。

**中に移すと余計に同期する場合や、参照を共有する場合は[計算結果をメモ化する](selective-memo.md#依存配列)。** 例えば選択行だけで同期したいとき、`find` を中に移して `[items, id]` にすると、ほかの行の更新でも同期が走る。`selective` では `useMemo`（関数は `useCallback`）、`forbid` では `"use memo"` 付き hook の戻り値を依存にする。

外部ストアの購読はコンポーネント直下の hook に残す。保存先のオブジェクトだけを依存にメモ化すると、内部の変更を見落とすことがある。

### 手動メモの依存配列

**Effect がなくても、計算は中で行い、依存配列には元の値を書く。** 今は Compiler が参照を再利用していても、別の計算を足しただけで再計算の条件が広がり、手動メモの目的が失われることがある。

例えば `const ids = items.map((item) => item.id);` を外に置いて `[ids]` にするとエラーになる。検索用のデータを作るときだけ必要なら、次のように書く。手動メモは増えない。

```tsx
const query = useMemo(() => {
  const ids = items.map((item) => item.id);
  return { ids, sort: "asc" };
}, [items]);
```

`useCallback` でも、呼び出すたびに作ってよい値なら `useCallback(() => send(items.map((item) => item.id)), [items, send])` と書ける。同じ参照を保ちたい場合は、渡す値をメモ化する。ほかの hook の呼び出しはコンポーネント直下に残す。

次は合計の計算でも `ids` を使う例。エラーは `[ids]` の位置に出る。

```tsx
const ids = items.map((item) => item.id);
const total = ids.reduce((sum, id) => sum + (prices[id] ?? 0), 0);
const query = useMemo(() => ({ ids, sort: "asc" }), [ids]); // ids がエラー

useEffect(() => {
  fetchPrices(query.ids).then(setPrices);
}, [query]);
```

合計の計算を加えると、価格の更新で `ids` が作り直され、`query` の参照も変わることがある。すると取得結果を保存するたびに次の取得が始まる。このルールは表示用の計算を追加する前から同じ箇所を報告する。

**表示と同じ参照が必要なら、その計算もメモ化する。** 上の例なら `selective` では先頭を `const ids = useMemo(() => items.map((item) => item.id), [items]);` に変える。`[ids]` と `[query]` は残す。`forbid` では `items` を受け取って必要な値を返す `"use memo"` 付き hook に計算をまとめる。

`const` の別名や固定のプロパティを経由しても検査する。複数の場所から同じメモを使っても、同じ依存箇所は一度だけ報告する。`useMemo` / `useCallback` も依存配列をその場で書き、各要素を列挙する。

**custom hook の引数はこのルールでは検査しない。** `"use memo"` の有無にかかわらず、`useQuery(ids)` が `ids` に応じて新しい参照を返せば、同じ再取得が起こり得る。`useQuery(items)` として中で計算するか、渡す `ids` をメモ化する。入力が同じでも毎回新しい参照を返す場合は、戻り値の作り方も確認する。

### 依存に使う文字列

Effect でも手動メモでも、真偽値・数値・文字列は `Object.is` で値を比較する。同じ値を計算し直しても、それだけで依存は変わらない。

テンプレートへの埋め込み、文字列の `+`・`+=`・`concat`、`JSON.stringify`、`join`、`String`、`toString` などで組み立て、Effect や個々の手動メモだけで使う文字列はエラー。依存配列から計算元が分かるようにする。比較のためだけに依存配列に書く場合も含む。表示やイベント処理でも使う文字列、真偽値・数値の計算、`trim()` などの正規化は外に残せる。独自関数の内部や別ファイルの使い方までは追わない。

送信用の URL などは使う側の Effect・`useMemo`・`useCallback` の中で組み立てる。比較専用の文字列は取り除き、元の値を依存にする。

### 再取得や再接続が増えたら

**ID の変更だけを知りたいなら、`items` を依存に残し、Effect 内で前回の ID 一覧と比較する。** 同じなら進行中の処理を保つ。`return start(ids)` の例に早期リターンだけを足すと、比較の前にクリーンアップが走って処理が止まる。切り替え時は前の処理を停止し、アンマウント時の後始末は別の Effect に分ける。

<details>
<summary>取得と接続の例</summary>

取得には `useIdSync(items, startLoad)`、接続には `useIdSync(items, startConnection)` を使う。ここでは ID の順序も区別する。`start` が変わっても切り替わるので、下の開始関数はモジュール直下に置く。

```tsx
type Start = (ids: number[]) => () => void;

function useIdSync(items: { id: number }[], start: Start) {
  const live = useRef<{ ids: number[]; start: Start; stop: () => void } | null>(null);
  useEffect(() => {
    const ids = items.map((item) => item.id);
    const prev = live.current;
    if (
      prev?.start === start &&
      prev.ids.length === ids.length &&
      ids.every((id, i) => id === prev.ids[i])
    )
      return;
    live.current = null;
    prev?.stop();
    live.current = { ids, start, stop: start(ids) };
  }, [items, start]);

  useEffect(
    () => () => {
      live.current?.stop();
      live.current = null;
    },
    [],
  );
}

function startLoad(ids: number[]) {
  const controller = new AbortController();
  const { signal } = controller;
  load(ids, signal).then(
    (data) => {
      if (!signal.aborted) show(data);
    },
    (error) => {
      if (!signal.aborted) report(error);
    },
  );
  return () => controller.abort();
}

function startConnection(ids: number[]) {
  const socket = connect(ids);
  return () => socket.close();
}
```

開発時の StrictMode では初回に開始 → 停止 → 再開する。停止時に記録も消し、古い応答を反映しない。ID が同じ更新で処理が続き、変更時に切り替わり、アンマウント後に残らないことを確認する。

</details>

### 自動修正と再検査

`npx oxlint --fix` の後で `npx oxlint` を実行する。ほかのルールと修正範囲が重なるときは、差分を確認してもう一度この組を実行する。

- 単独の `const` で、コンポーネントの引数から作る単純なオブジェクトや配列、`() => send(id)` のような関数、型が分かる配列の `map(x => x.id)` などが候補。引数の値はレンダー間で直接書き換えず、プロパティの読み取りは純粋であることを前提とする。
- 直後の Effect または `selective` の `useMemo` だけで使う場合は宣言を中に移し、ほかの依存と戻り値を保つ。ほかでも使う場合は `selective` で `useMemo` または `useCallback` を試す。`forbid` では hook の切り出し範囲と名前を人が決める。
- `useCallback` の中に移すと呼ぶたびに新しい参照ができるため、自動では移動しない。`selective` では元の宣言のメモ化を試す。[依存に使うメモは自動削除から保護する](selective-memo.md#依存配列)。お試しの `reactMemoLintTrial()` は警告のみで、自動修正しない。
- 選択結果や文字列は元の値を依存にすると実行回数が増え得るため、自動で移動しない。再コンパイルして Compiler とメモ化の診断、コメント、型エラーを確認した候補だけを適用する。同期のタイミングや参照の共有が意図どおりかは差分とテストで確認する。

<a id="memo-scope"></a>

## no-wide-memo-scope

> 第 1〜4 段が 0 件なら、[第 5 段](#段ごとの進め方)の提案はまとめて適用してよい。修正後に再検査し、第 1〜4 段の報告が増えたら戻す。

両設定で既定無効。[性能調査のために有効にした場合](memo-scope.md)も、同じ関数に上の段の報告があれば、警告も含めてそちらを先に直す。先の修正で提案が変わったり消えたりする。コンパイル失敗や `no-dropped-memoization` が残る関数には第 5 段の報告は出ない。

第 5 段の報告が残ったら、検査時と同じ設定・対象で次を実行する。

```sh
npx oxlint --fix
npx oxlint
```

Oxlint 1.99.0 の `--fix` は複数の関数の提案をまとめて 1 巡分適用する。ほかのルールの修正も入りうるので差分を確認する。宣言の並び替えや宣言時の `String()` など、[再コンパイルで効果を確認した提案](memo-scope.md)を使う。提案のない計算は変更しない。自分で hook に切り出すと第 3 段の報告が再発することがある。

`--fix` の実行結果だけで終了を判断しない。続く通常の検査で第 1〜4 段の報告が増えたら今回の変更を戻す。第 5 段に新たに出た報告も、最新の結果に基づいてまとめて直せる。安全な案が尽きたら[相談して止める](#判断に迷ったら)。報告が 0 件になったら[最後の確認](#段ごとの進め方)を行って終了する。

## 判断に迷ったら

値をそのまま返す hook にしかならない、画面の挙動が変わる、Rules of React に反する、契約や意図が分からない場合は、対象コード・報告・試した変更と再検査結果を添えて相談する。
