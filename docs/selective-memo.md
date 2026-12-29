# 必要な手動メモだけを残す

普段は計算や関数をそのまま書く。Compiler がメモ化をやめたら、Oxlint が修正候補を再コンパイルし、再計算の条件を比較する。既にキャッシュがある箇所には、条件が広くても手動メモを追加しない。

## 設定と移行

`react-memo.config.json` で `manualMemoization` を省略すると `selective` になる。v0.6.1 から更新した場合も同じ。次の設定だけで始められる。

```json
{
  "directories": ["src"]
}
```

手動メモの禁止を続ける場合は、既存の設定に `"manualMemoization": "forbid"` を追加する。[更新手順](../README.md#v061-からの更新)と [禁止を続ける場合の直し方](memo-lint.md)を参照。

アプリ・テスト・Storybook のすべてで、同じ入力を同梱の `reactCompiler()` に通すことが前提。Compiler を通さない実行環境では、手動メモを外すと参照や実行回数が変わり得る。設定は Compiler の変換オプションに影響しない。

| 検査                                                           | `selective`（省略時）                         | `forbid`                                      |
| -------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------- |
| `no-manual-memoization`                                        | `React.memo` を禁止                           | `useMemo`、`useCallback`、`React.memo` を禁止 |
| `no-dropped-memoization`                                       | エラー。検証できた修正を提案                  | エラー                                        |
| `no-wide-memo-scope`                                           | 無効                                          | エラー                                        |
| `no-redundant-memoization`                                     | 生成 JS を保って外せる手動メモを報告          | 無効                                          |
| `memo-dependencies`、`preserve-manual-memoization`、`use-memo` | エラー                                        | 無効                                          |
| `exhaustive-deps`                                              | 手動メモを除外し、Effect の依存漏れなどを検査 | 通常の検査                                    |

どちらも `no-bailout`、`require-compilation`、opt-out と抑制の禁止を維持する。手動メモや依存のルールを個別に上書きしている場合は、プリセットと競合しないか確認する。別プラグインで通常の `exhaustive-deps` を重ねると、Compiler が保持するオブジェクトにも手動メモを求めることがある。

`useEffect`、`useLayoutEffect`、`useInsertionEffect`、`useImperativeHandle` は依存を検査する。独自の Effect 用 hook は Oxlint の `react-memo/exhaustive-deps` の `additionalHooks` で登録する。

切り替える前後で同じファイルに対して `npx oxlint` を実行し、警告も含めた差分を見る。既に手動メモがなくても、別名で import した Effect や `useInsertionEffect` の依存漏れが初めて報告されることがある。例えば次の `id` の漏れは `--fix` で変更しない。`id` ごとに再同期するなら `[id]` にし、初回だけの処理なら同期対象とイベント処理を分ける。

```tsx
import { useEffect as observe } from "react";

function Panel({ id }) {
  observe(() => sync(id), []);
  return <div />;
}
```

## 直す順番

1. [第 1〜2 段](memo-lint.md)で対象漏れや最適化の見送りを解消する。手動メモの依存に過不足があれば実際の参照と合わせる。Effect の依存漏れは別に直す。
2. `npx oxlint` で候補を確認し、`npx oxlint --fix` で適用する。ファイル内の修正を一つにまとめ、最初の該当箇所に表示する。宣言の順序、計算の純粋性、参照の安定性を確認する。ほかのルールによる修正も差分に含まれる。
3. 消失が残る場合は下記の「自動修正できないとき」に従う。第 4 段の検査も通し、再度 Oxlint、型検査、テスト、ビルドを確認する。報告がなくなったら終了する。

## 消失の修正候補をどう比べるか

```tsx
const key = make(a);
const [b] = useState(0);
const result = calc(key, b);
return <div>{result}</div>;
```

この例では、`key` を `useState` の後に移すと、消失は直っても `b` が変わるたびに `make(a)` まで実行される。次の形なら `make` の比較条件は `[a]`、`calc` は `[b, key]` になる。

```tsx
const key = useMemo(() => make(a), [a]);
const [b] = useState(0);
const result = calc(key, b);
return <div>{result}</div>;
```

- hook をまたぐ値について、独立した hook の後への宣言移動と、関数直下の `const` の初期値を包む案を試す。関数式は `useCallback`、ほかは `useMemo` を使う。早期 return の後には hook を追加しない。手前で完了したループは、それだけでは修正を妨げない。依存の初期化前の読み出しも避ける。
- hook と計算が同じ式なら、先頭で必ず評価される hook の呼び出しを取り出す。例えば `return useRows() ?? []` を `const rowsResult = useRows(); return rowsResult ?? []` にできる。途中の条件や getter を飛び越えない。
- ファイル全体を再コンパイルする。消失が減り、対象のキャッシュを生成コードで確認でき、追跡できた既存の宣言のキャッシュが消えず依存元も増えない案を残す。コンパイル結果の成否、Compiler の lint、消失などの診断、コメントも照合する。
- 同じ関数直下の宣言を対応付け、比較条件をたどって props や hook の戻り値などの依存元に展開する。候補間で比較できる宣言ごとに集合の包含関係を調べ、同じなら対象の直接の比較条件も比べる。条件が同じなら移動を優先する。どの案も他の全案と同じかそれ以上に狭いと確認できなければ自動修正しない。
- この判定は試した候補と観測できた宣言に限る。すべての JSX や変更頻度、実際の再レンダリング回数、変更の全組み合わせについて最適性を保証しない。`String()` などの変換は提案しない。既存の変換も自動で書き換えない。

### 以前のプリミティブ変換との比較

上の例で `make` の戻り値が既に文字列、数値、真偽値のとき、それぞれ同じ型の `String`、`Number`、`Boolean` で包むと、後段の `calc` は `useMemo` と同じ `[b, key]` で比較された。hook が `key` を引数に使う場合も確認している。

生成 JS の実行テスト（リポジトリの `test/primitive-cache.test.mjs`）では、初回、`b` だけ変更、同じ入力、`a` を変えて同じ加工結果、加工結果も変更、の順に呼び出す。3 種とも、両案で加工と利用の実行は各 3 回。文字列の例では別の入力だけが変化したときのコールバックの同一性も確認している。この比較から、任意の式の同等性は推論しない。とくに `null` や `undefined`、オブジェクトの変換は値そのものを変え得る。

## 余分な手動メモを外す条件

同じファイル・同じ Compiler でラッパーを一つ外し、ソースマップを除く生成 JS が全文一致することを求める。依存配列が同じでも、別の計算とキャッシュが統合される場合は残す。Effect の依存として使う変数は、外すとソース上の依存ルールに抵触し得るので残す。

対象は React からの import を追える呼び出しで、変数の初期値や直接の戻り値など。単純な型引数は変数の型に移す。型検査で推論の変化が見つかったら変数に型を明示する。コールバックが別の変数、依存が配列リテラル以外、コメントが消えるなど、変換を確認できない場合は見送る。

## なぜ往復しないか

採用するたびにそのソースを解析し直す。追加・移動は消失件数を必ず減らす。削除は消失件数を増やさず、手動メモ数を減らす。この二つを順に比べると毎回小さくなるので、回数の上限を設けずに停止する。独立に判定した追加・削除を一括適用しない。この性質は同じ Compiler とこの自動修正だけでのもの。手作業や別ルールの変更を含む場合は再検査する。

## 自動修正できないとき

未解決の消失はエラーとして残る。同じメモ化の単位で宣言前の参照とほかの原因が報告されたら、**宣言前の参照を先に直して再検査する**。表示順や変数名が違っても、診断に示された参照を直すだけで同じ単位のほかの報告も消えることがある。hook の順序を入れ替えたり、hook を `useMemo` の中に入れたりしない。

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
