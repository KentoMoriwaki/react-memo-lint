# メモ化が消えたときの直し方

普段は計算や関数をそのまま書く。どちらの設定でも、Compiler がメモ化をやめたときだけ、Oxlint が修正候補を再コンパイルして再計算の条件を比較する。既にあるキャッシュの条件が広いだけなら、遅いと分かった箇所を人が調べる。

| 設定                | 宣言移動や hook と計算の分離で十分な場合 | 計算に専用のキャッシュを作る場合                                  |
| ------------------- | ---------------------------------------- | ----------------------------------------------------------------- |
| `selective`（既定） | `--fix` で移動・分離                     | `--fix` で `useMemo` / `useCallback` を追加                       |
| `forbid`            | `--fix` で移動・分離                     | 比較条件を報告。書き手が `"use memo"` 付きの custom hook に分ける |

**`forbid` の `--fix` は custom hook を生成しない。** どの処理を一緒にテストしたいか、どの入力が一緒に変わるかはユースケースで変わる。人も AI も、切り出しの範囲・引数・名前を自分で決める。報告 1 件ごとに hook を 1 個作る必要はない。

### 中でほかの hook を呼ばない custom hook

**`selective` でも `forbid` でも、引数に応じて計算結果をメモ化するためだけの custom hook を書ける。** 例えば次の関数をモジュール直下に置くと、どちらのプリセットでも報告はなく、Compiler は `items` を比較して戻り値を再利用する。

```ts
export function useVisible(items: string[]) {
  "use memo";
  return items.filter(Boolean);
}
```

この例で `"use memo"` を省くと、Compiler は `useVisible` をコンパイル対象に選ばない。一方、Oxlint は hook 名の関数を検査するため、どちらの設定でも [`react-memo/require-compilation`](memo-lint.md#hook-not-compiled) がエラーになる。

## 直す順番

**手でコードを変える前に、プロジェクトのルートで次の 2 コマンドを順に実行する。** エディタや Vite で消失を見つけた場合も、AI に修正を任せる場合も同じ。

```sh
npx oxlint --fix
npx oxlint
```

先に宣言を移したり、手で `useMemo` を足したりしない。メモ化が戻ると、再計算の条件が広いままでも報告は消える。後から `--fix` を実行しても、そこは比較の対象にならない。[条件が変わる例](#消失の修正候補をどう比べるか)を参照。

1. 「このファイルの自動修正内容」は `--fix` が適用する変更のプレビュー。ファイルごとに 1 件の報告にまとめて表示する。適用後の差分で宣言の順序、計算の純粋性、参照の安定性を確認する。ほかのルールの修正も含まれる。
2. `--fix` が未解決のエラーで終了しても、続けて通常の検査を実行する。**再検査で残った報告だけを手で直す。** [第 1〜2 段](memo-lint.md)の対象漏れや最適化の見送りを解消し、手動メモの診断や Effect の依存漏れを確認する。次に[残った消失](#自動修正できないとき)、第 4 段の順で直す。
3. 手で直して新しい消失が出たら、再び `--fix` から始める。報告が 0 件になったら修正を終え、型検査、テスト、ビルドを確認する。

## 設定と移行

`react-memo.config.json` で `manualMemoization` を省略すると `selective` になる。手動メモを禁止する場合は `"manualMemoization": "forbid"` を指定する。

アプリ・テスト・Storybook のすべてで、同じ入力を同梱の `reactCompiler()` に通すことが前提。Compiler を通さない実行環境では、手動メモを外すと参照や実行回数が変わり得る。設定は Compiler の変換オプションに影響しない。

| 検査                                                                            | `selective`                             | `forbid`                                         |
| ------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------------------ |
| `no-dropped-memoization`                                                        | エラー。検証できた案を自動修正          | エラー。専用の hook が必要なら報告を残す         |
| [`no-wide-memo-scope`](memo-scope.md)                                           | 既定無効                                | 同左                                             |
| [`no-effect-derived-dependencies`](memo-lint.md#no-effect-derived-dependencies) | Effect 内で計算。共有時は手動メモも可   | Effect 内で計算。共有時は custom hook            |
| `exhaustive-deps`                                                               | Effect などの依存を検査。手動メモは除外 | 同左                                             |
| `no-manual-memoization`                                                         | `React.memo` を禁止                     | `React.memo` と `useMemo` / `useCallback` を禁止 |
| 生成 JS が変わらず安全に外せる手動メモ                                          | `no-redundant-memoization` で削除       | 禁止の報告で削除。重複報告しない                 |
| `memo-dependencies`、`preserve-manual-memoization`、`use-memo`                  | 残す手動メモの依存や使い方を検査        | 禁止するので無効                                 |

どちらも `no-bailout`、`require-compilation`、opt-out と抑制の禁止を維持する。手動メモや依存のルールを個別に上書きしている場合は、プリセットと競合しないか確認する。別プラグインで通常の `exhaustive-deps` を重ねると、Compiler が保持するオブジェクトにも手動メモを求めることがある。

### Effect の依存配列

まず [Effect 内で計算し、元の値を依存にする](memo-lint.md#no-effect-derived-dependencies)。ただし、`items.find(...)` のように[既存の要素を選ぶだけの処理](memo-lint.md#effect-selection)は外に残せる。中に移すと余計に同期する純粋な計算や、表示やほかの処理でも**同じ参照**が必要な計算は、次のように入力を明確にする。

**`selective`** では次のように書ける。

```tsx
const ids = useMemo(() => items.map((item) => item.id), [items]);
```

**`forbid`** では、例えば次の hook をモジュール直下に置き、コンポーネント内で `const ids = useProductIds(items);` とする。

```tsx
function useProductIds(items: { id: number }[]) {
  "use memo";
  return items.map((item) => item.id);
}
```

どちらでも以下のように使う。`ids` をほかで使わなくなったら、取得用の計算を Effect 内に移せる。

```tsx
const total = ids.reduce((sum, id) => sum + (prices[id] ?? 0), 0);
useEffect(() => {
  load(ids).then(setPrices);
}, [ids, load]);
```

`no-effect-derived-dependencies` は React の `useEffect`、`useLayoutEffect`、`useInsertionEffect` に適用する。依存配列の要素が真偽値・数値・文字列ならその計算を外に残せる。比較用に文字列化して中で復元する方法は使わない。

`react-memo/exhaustive-deps` は公式の `exhaustive-deps` で依存漏れを検査する。Compiler が参照を再利用できるため、レンダー中にオブジェクトなどを作る構文だけから毎回依存が変わると判断する診断は除く。

`useEffect`、`useLayoutEffect`、`useInsertionEffect`、`useImperativeHandle` は依存を検査する。独自の Effect 用 hook は Oxlint の `react-memo/exhaustive-deps` の `additionalHooks` で登録する。

v0.7.0 と同じ入力・同じプリセットで報告が 0 件だった場合、`selective` に新しい検査はない。`forbid` から更新すると、別名で import した Effect や `useInsertionEffect` の依存漏れが初めて報告されることがある。例えば次の `id` の漏れは `--fix` で変更しない。`id` ごとに再同期するなら `[id]` にし、初回だけの処理なら同期対象とイベント処理を分ける。

```tsx
import { useEffect as observe } from "react";

function Panel({ id }) {
  observe(() => sync(id), []);
  return <div />;
}
```

## 消失の修正候補をどう比べるか

```tsx
const key = make(a);
const [b] = useState(0);
const result = calc(key, b);
return <div>{result}</div>;
```

ここでは `Panel` が文字列 `a` を受け取る。`key` を `useState` の後に移すと、消失は直っても `b` が変わるたびに `make(a)` まで実行される。両設定ともこの移動を見送る。

**`selective` の自動修正**

```tsx
const key = useMemo(() => make(a), [a]);
const [b] = useState(0);
const result = calc(key, b);
return <div>{result}</div>;
```

生成コードでは `make` は `[a]`、`calc` は `[b, key]` を比較する。`a` が変わっても `key` が同じなら `calc` の再実行は不要になる。

**`forbid` の再検査で残る報告**

この例のソースは変わらない。診断から次のことが分かる。

- `key` の計算が `useState` をまたぎ、`result` が `key` を使う。
- `key` を独立にメモ化した試行では `[a]` を比較する。宣言を移すと `[a, b]` に広がる。
- `b` に依存しない処理を `"use memo"` 付きの custom hook に分ける。たとえば検索キーの正規化なら、純粋な加工関数を単体テストできる形に保ち、hook では入力と結果の関係だけを扱える。別の入力で変わる `calc` は呼び出し側に残せる。

切り出したら再び `npx oxlint --fix` と `npx oxlint` で検査する。`"use memo"` はコンパイルを指定する。狙った条件でキャッシュされるかは、必要に応じて [解析 API](../README.md#ファイル単体の解析-api) で hook の戻り値の比較条件を確認する。キャッシュが残っていて広いだけのコードは既定の検査を通る。

### 自動修正の判定

- 独立した hook の後への宣言移動と、関数直下の `const` の初期値を独立にメモ化する案を試す。早期 return の後に hook を追加する案や、依存の初期化前に読み出す案は試さない。
- 比較のため、関数式を `useCallback`、ほかを `useMemo` で包む案をメモリ上で再コンパイルする。`forbid` ではその案の編集や import を適用しない。診断の比較条件はこの試行の結果で、これから書く hook の条件を保証するものではない。
- 宣言移動で一緒に報告が消える計算も調べる。元の計算から依存をたどれない入力を比較するようになる移動は、独立したメモ化の試行が成立しなくても見送る。
- hook と計算が同じ式なら、先頭で必ず評価される hook の呼び出しを取り出す。例えば `return useRows() ?? []` を `const rowsResult = useRows(); return rowsResult ?? []` にできる。途中の条件や getter を飛び越えない。
- ファイル全体を再コンパイルする。消失が減り、対象のキャッシュを生成コードで確認でき、追跡できた既存の宣言のキャッシュが消えず依存元も増えない案を残す。コンパイル結果の成否、Compiler の lint、消失などの診断、コメントも照合する。
- 同じ関数直下の宣言を対応付け、比較条件をたどって props や hook の戻り値などの依存元に展開する。候補間で比較できる宣言ごとに集合の包含関係を調べ、同じなら対象の直接の比較条件も比べる。条件が同じなら移動を優先する。どの案も他の全案と同じかそれ以上に狭いと確認できなければ自動修正しない。
- この判定は試した候補と観測できた宣言に限る。すべての JSX や変更頻度、実際の再レンダリング回数、変更の全組み合わせについて最適性を保証しない。`String()` などの変換は提案しない。既存の変換も自動で書き換えない。

### 切り出す範囲を決める

- 診断の入力と再計算の候補をたどり、同じ入力で変わる計算をまとめる。例えば列の絞り込みと検索を分けると、検索語だけの変更で列の絞り込みをやり直さずに済む。関連する報告は一緒に解消する場合がある。
- 比較条件と引数は一致するとは限らない。`[]` と表示されても、イベントで使う ref などが必要な場合がある。条件の中でしか読まないプロパティや getter、`ref.current` を引数として先に読み出さない。
- 後続の文で `push` する配列などは初期化だけをキャッシュしない。作成と書き換えを一つの計算にまとめ、完成した値を返す。

[公開アプリでの自動修正と、手で切り出した例の比較](repair-comparison.md)も参照。

### 以前のプリミティブ変換との比較

上の例で `make` の戻り値が既に文字列、数値、真偽値のとき、それぞれ同じ型の `String`、`Number`、`Boolean` で包むと、後段の `calc` は `useMemo` と同じ `[b, key]` で比較された。hook が `key` を引数に使う場合も確認している。

生成 JS の実行テスト（リポジトリの `test/primitive-cache.test.mjs`）では、初回、`b` だけ変更、同じ入力、`a` を変えて同じ加工結果、加工結果も変更、の順に呼び出す。3 種とも、両案で加工と利用の実行は各 3 回。文字列の例では別の入力だけが変化したときのコールバックの同一性も確認している。この比較から、任意の式の同等性は推論しない。とくに `null` や `undefined`、オブジェクトの変換は値そのものを変え得る。

## 余分な手動メモを外す条件

両設定で同じ削除を試す。外せなかった場合、`selective` なら依存と使い方が正しい手動メモを残せる。`forbid` では禁止の報告が残るので、[保持する期間と依存の意図](memo-lint.md#no-manual-memoization)を確認して外す。外して消失が出た場合は、また `--fix` から始める。

同じファイル・同じ Compiler でラッパーを一つ外し、ソースマップを除く生成 JS が全文一致することを求める。依存配列が同じでも、別の計算とキャッシュが統合される場合は残す。Effect の依存配列に使う手動メモは、生成 JS が同じでも自動で外さない。別名やプロパティ経由の使用も調べる。

対象は React からの import を追える呼び出しで、変数の初期値や直接の戻り値など。単純な型引数は変数の型に移し、ファイルの型エラーが増える場合は削除を見送る。型検査で推論の変化が見つかったら変数に型を明示する。コールバックが別の変数、依存が配列リテラル以外、コメントが消えるなど、変換を確認できない場合は見送る。

## なぜ往復しないか

消失の修正と手動メモの削除については、採用するたびにそのソースを解析し直す。消失に対する追加・移動は消失件数を必ず減らす。削除は消失件数を増やさず、手動メモ数を減らす。この二つを順に比べると毎回小さくなるので、回数の上限を設けずに停止する。独立に判定した追加・削除を一括適用しない。**停止は自動で直せる候補が尽きたことを意味する。報告が 0 件になる保証はない。** 同じ入力・設定・Compiler でこの自動修正だけを使う場合の性質。手作業や別ルールの変更を含む場合は再検査する。

## 自動修正できないとき

[自動修正と再検査](#直す順番)を済ませてから、残った消失を調べる。同じメモ化の単位で宣言前の参照とほかの原因が報告されたら、**宣言前の参照を先に直して再検査する**。表示順や変数名が違っても、診断に示された参照を直すだけで同じ単位のほかの報告も消えることがある。hook の順序を入れ替えたり、hook を `useMemo` の中に入れたりしない。

| 診断で見る箇所                                                   | 次の修正                                                                                                                                                                                  |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同じ関数の `purity`                                              | 指摘された行の時刻や乱数の取得を描画から分離する。時刻が必要なタイミングに合わせてイベントや購読で更新し、state や props で渡す。同じ関数の別の行の計算も、純粋性が戻ってから再検査する。 |
| 「宣言前」や「宣言より前」に参照する関数                         | 宣言後にしか使わない関数は後に置く。先の hook に渡すコールバックが後の hook の戻り値を読む場合、[その値を使う処理を宣言後の関数に移す](#callback-before-declaration)。                    |
| `ref` をまたぐ                                                   | ref の作成と読み書きするハンドラを専用の hook に集める。DOM への接続には ref または ref コールバックを返す。`ref.current` を依存に入れない。                                              |
| 引数の残りのプロパティ                                           | props を受け取り、hook に必要な項目だけ先に読む。`...rest` は最後の hook の後で取り出すか、必要な項目を明示する。                                                                         |
| 「書き換えられる可能性」                                         | 値の宣言自体が hook を含むなら、先に hook と加工を分ける。間の hook が入力を使うなら必要な値だけ渡す。表示専用の加工は独立した子コンポーネントに移す。                                    |
| 「特定できませんでした」「キャッシュを保つ修正を確認できません」 | 表示された範囲で、まず hook と既定値の選択、配列の生成、加工を別の文に分ける。既に分かれている場合は、入力が異なる計算を別々の関数や子コンポーネントへ移す。                              |
| 条件に包含関係がない                                             | 一方の条件だけを狭めると他方が広がる。共有する中間値と、それぞれの入力だけを使う計算を分けて再検査する。                                                                                  |
| 条件内やループ内の `use()`                                       | 条件を保って結果を変数に取り出す。ループなら 1 要素を扱う子コンポーネントに分ける。                                                                                                       |

例えば hook と配列の加工を分けるときは、次のように呼び出し順を維持する。`useRows` から返る行の一覧を直接子に渡せる場合は、絞り込みも子に任せられる。

```tsx
// 変更前
const visible = useRows()?.filter(matches) ?? [];
const theme = useTheme();

// 変更後
const rows = useRows();
const theme = useTheme();
const visible = rows?.filter(matches) ?? [];
```

モジュールに出してよいのは、全インスタンスが共有できる不変の値だけ。初期化を一度に限定したいだけなら、参照の寿命を確認して state の初期化関数などを使う。変更後は再度 `npx oxlint --fix` と `npx oxlint` を実行し、型検査、テスト、ビルドで動作を確かめる。

<a id="callback-before-declaration"></a>

### 宣言前の参照を直す例

`useAction` に渡した `onError` が、後の `useLoaded` で宣言する `list` を参照している。失敗時にしか呼ばれない関数でも、Compiler がメモ化しようとする範囲は宣言前から始まる。この例では `list` が `usePending` をまたぐという報告も出る。

変更前

```tsx
const { run } = useAction({
  onError: (error) => {
    if (isNetworkError(error)) list.setError(error);
  },
});
const list = useLoaded(load);
usePending(list.data);
const label = describe(list.error);
return <button onClick={() => run(save)}>{label}</button>;
```

変更後

```tsx
const { run } = useAction();
const list = useLoaded(load);
usePending(list.data);

async function saveList() {
  try {
    return await save();
  } catch (error) {
    if (isNetworkError(error)) list.setError(error);
    throw error;
  }
}

const label = describe(list.error);
return <button onClick={() => run(saveList)}>{label}</button>;
```

この例の `run` は渡された関数の失敗を内部で処理する。`run` の外で捕まえると、失敗が呼び出し側に届かない。`saveList` の中で `await` して失敗を捕まえ、通信エラーのときだけ一覧を更新し、同じエラーを投げ直して `run` の通常の失敗処理も残す。成功時は保存結果をそのまま返す。hook の順序は同じで、`useRef` や `useLayoutEffect` を追加せずに両方の報告が消える。

移す前に、元の `onError` が扱う失敗の範囲を確認する。この例では `run` が実行するのは保存だけで、`list.setError` の参照は安定している。複数の操作で共有している場合は対象の操作すべてに同じ処理を適用する。最新の値が必要な場合や、失敗時の処理順に意味がある場合は、その条件も保てるか確認する。
