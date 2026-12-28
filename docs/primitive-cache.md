# 値の書き方で React Compiler のキャッシュは分かれるか

`react-memo-lint` v0.5.1 同梱の Compiler（`0.163.0-memo-ir.1`、React 19、client）で調べた。小さな例では、`String()` や `Boolean()` だけで再計算を減らせた。一方、調査のきっかけになった実アプリの `closeEvent` では、**文字列の変換と関数の宣言位置の変更を組み合わせたときに、比較条件が 18 個から 4 個に減った。**

## 実アプリの `closeEvent` を再測定

約 500 行のコンポーネントで、`closeEvent` が読む値は文字列系の 4 つだけだった。元のコードでは `no-dropped-memoization` は 0 件だったが、関数を作るキャッシュには 18 個の比較条件があった。修正後の `analyzeSource` を含む PR のビルドと、Compiler が生成したコードの両方で条件を確認した。

| 読んでいる文字列を `String()` で包む | `closeEvent` の宣言を、読む値の計算より後ろに移す | 比較条件の数 |
| ------------------------------------ | ------------------------------------------------- | ------------ |
| なし                                 | なし                                              | 18           |
| あり                                 | なし                                              | 18           |
| なし                                 | あり                                              | 21           |
| あり                                 | あり                                              | 4            |

両方を適用したときの条件は `date`、`requestedDensity`、`start`、`view`。変換だけでは変わらず、宣言を移すだけでは 3 個増えた。後述の合成例と違い、この実例では解析の修正後も、変換だけで 4 条件に分かれることはなかった。

### 実際のコードで変換だけが効く箇所はどれくらいあったか

変換だけでキャッシュが分かれる箇所を探す lint ルールを試作し、React アプリ 3 つ、合計 1,000 ファイル以上で試した。動作確認用に入れた例は検出したが、実際のコードでの報告は 0 件だった。今回調べた範囲では、この方法だけで改善できる箇所を見つける効果が小さく、ルールの採用は見送った。

## 前段と後段の両方を見る

`fmt` と `calc` は別モジュールから import した関数。次の `key` の右辺だけを変え、生成コードの比較条件と呼び出し回数を調べた。

```tsx
const key: string = fmt(a);
const x = calc(key, b);
return <div x={x} />;
```

- 元の形では `a` か `b` が変わると、両方を実行する。型注釈を付けても同じだった。
- `const key = String(fmt(a))` では `fmt(a)` を `[a]` でキャッシュし、その結果を毎レンダー `String` に渡す。`calc` の比較条件は `[b, key]`。**`b` だけ変われば `fmt` を省ける。`a` が変わっても `key` が等しければ `calc` を省ける。** この例では JSX を含むキャッシュのスロット数は 5 から 7 に増えた。
- 宣言を保ち、`calc(String(key), b)` としても同様に分かれた。単に別名を付けて渡すだけでは分かれなかった。

表の回数は、`fmt(a)` が `a.trim()` を返すとき、`(a, b)` を `("1", 1)` → `("1", 2)` → `("1", 2)` → `(" 1", 2)` の順に与えた合計。比較のため、戻り値の意味が変わる式も含めた。型注釈は外している。

| `key` の右辺                                                                                     | `fmt` の条件 | `calc` の条件 | 回数（fmt / calc） |
| ------------------------------------------------------------------------------------------------ | ------------ | ------------- | ------------------ |
| `fmt(a)`、`fmt(a) as string`、`fmt(a) satisfies string`                                          | 共通         | `[a, b]`      | 3 / 3              |
| `fmt(a) ?? ""`、`fmt(a) \|\| ""`、`fmt(a).toString()`、`fmt(a).length`、`JSON.stringify(fmt(a))` | 共通         | `[a, b]`      | 3 / 3              |
| `String(fmt(a))`、`` `${fmt(a)}` ``、`String(fmt(a) ?? "")`                                      | `[a]`        | `[b, key]`    | 2 / 2              |
| `Boolean(fmt(a))`、`!!fmt(a)`、`fmt(a) != null`、`typeof fmt(a)`                                 | `[a]`        | `[b, key]`    | 2 / 2              |
| `Number(fmt(a))`、`+fmt(a)`                                                                      | `[a]`        | `[b, key]`    | 2 / 2              |
| `fmt(a) + ""`、`fmt(a) ? true : false`                                                           | 毎回         | `[b, key]`    | 4 / 2              |

最後の行でも `no-dropped-memoization` は 0 件。後段だけ見れば分割できたように見えるが、前段は入力が同じでも実行する。逆に、単に条件の個数を比べると `[a, b]` と `[b, key]` はどちらも 2 個なので、分割の効果を見落とす。

### 間にある無関係な計算

```tsx
const key: string = fmt(a);
const isDay = view === "day";
const x = calc(key, b);
return <div x={x} day={isDay} />;
```

この順だと `[a, b, view]` が共通の条件になり、`view` だけ変えても `fmt` と `calc` が両方走った。最初の行だけを `const key: string = String(fmt(a))` にすると、`isDay` を移動せずに両方の再実行を省けた。`day` の値は更新された。

## 合成例で 18 条件の内側に 4 条件ができる場合

次は 4 値を読む関数を含む合成例。比較条件が 18 個になるように、`calc` にだけ渡す props を 11 個足した。

```tsx
const selected = events.find((e) => e.id === id);
const key = fmt(a);
function closeEvent() {
  return close(key, b, c, d);
}
const x = calc(key, selected, view, p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10);
return <div x={x} onClose={closeEvent} />;
```

初回の後に `view` だけ変え、前回の `onClose` と参照を比較した。どのケースでも `no-dropped-memoization` は 0 件だった。

| 変更した箇所                                     | `calc` の比較数 | `closeEvent` を作る比較数 | `onClose` の参照 | 2 回目の fmt / calc |
| ------------------------------------------------ | --------------- | ------------------------- | ---------------- | ------------------- |
| 変更なし                                         | 18              | 18                        | 変わる           | fmt、calc           |
| イベント内だけ `close(String(key), b, c, d)`     | 18              | 18                        | 変わる           | fmt、calc           |
| 宣言で `String(fmt(a))` またはテンプレート文字列 | 18              | 4                         | 同じ             | calc                |
| レンダー中に `calc(String(key), selected, …)`    | 18              | 4                         | 同じ             | calc                |

`selected` を作ってから `calc` に渡すまでの範囲が残る。それでも Compiler は外側の条件に入った後、内側で関数の生成を省ける。以下は生成コードの構造を簡略化したもの。

```js
if (/* 18 個のどれかが変わった */ changed) {
  // selected を取得し、[a] でキャッシュした fmt の結果から key を得る
  if ($[24] !== b || $[25] !== c || $[26] !== d || $[27] !== key) {
    t4 = _closeEvent(key, b, c, d);
    // 入力と結果を保存
  } else {
    t4 = $[28];
  }
  closeEvent = t4;
  // calc を実行し、closeEvent と結果を外側にも保存
}
```

v0.5.1 の `analyzeSource` は `closeEvent = t4` の代入位置から外側の 18 条件を返していた。この変更で、生成された一時変数が内側のキャッシュから来ていれば、その生成条件を返すようにした。**18 と表示されていた実例すべてに内側の条件があるとは限らない。** 元のコードで確認するときは、生成された関数を作る箇所までたどる。

## 分かれないときの切り分け

- **値が複数ある場合**。上の例から `selected` と追加 props を外し、`key = fmt(a)`、`label = fmt(b)`、`closeEvent`、`calc(key, label, view)` の順にした。`closeEvent` は `key, label, c, d` を読む。引数を片方だけ `String` で包んでも `[a, b, c, d, view]`。両方包むと `[c, d, key, label]` になった。
- **オブジェクトが残る場合**。`selected` の代わりに `selected?.id ?? ""` を渡しても、試した例ではまとまりが残った。元から文字列 ID と空文字だけを扱う仕様なら、`String(selected?.id ?? "")` と `String(fmt(a))` の併用で `find` を `[events, id]` に分けられた。オブジェクト自体が必要なら文字列化は使えない。
- **順序や hook を変える場合**。`key = fmt(a)`、`closeEvent`、`x = calc(key, view)` の例では、関数を `x` の後に置くだけで関数は 4 条件になったが、`fmt` と `calc` は `[a, view]` のまま。`useFmt(a)` にすると呼び出し側の関数は 4 条件、`calc` は `[key, view]`。ただし、`find` とその利用の間に hook を挟んだ例では `no-dropped-memoization` が 1 件出た。移動や切り出しの後も両方の診断を確認する。

`String(undefined)` は `"undefined"`、`Boolean("false")` は `true`。変換によって値や型が変わる場合は適用しない。安い処理では追加の変換・比較・保存の方が重くなることもある。

## 合成例の再現方法

```sh
npm ci
npm run build
node --test test/primitive-cache.test.mjs
```

テストは固定の TSX をコンパイルし、同じキャッシュ配列を使って生成関数を繰り返し実行する。測っているのは関数の呼び出し回数と参照の同一性。実アプリの描画時間や子の再レンダー数は測っていない。
