# React のコードを書くときに守ること

react-memo-lint を使うプロジェクトでは、**関数は受け取ったデータを書き換えない**。変更が必要なら変更箇所までコピーする。

React Compiler は呼び出し先の挙動が分からないと、引数が書き換わる可能性を考慮する。その結果、[hook をまたぐメモ化が消える](memo-lint.md#no-dropped-memoization)ことがある。消失は lint で見つけて直し、呼び出し先が約束を守っているかはレビューで確かめる。

計算や関数はまずそのまま書く。`React.memo` は使わない。`useMemo` / `useCallback` は [`manualMemoization` の設定](selective-memo.md)に従う。

**Effect・`useMemo`・`useCallback` では、計算は中で行い、依存配列には元の値を書く。** 例えば `items.map(...)` の結果を `useMemo` だけで使うなら、中で `map` して `[items]` にする。ほかでも同じ参照が必要なら[その参照もメモ化する](memo-lint.md#手動メモの依存配列)。真偽値・数値・通常の文字列はそのまま使える。

## lint だけでは確かめられないこと

1. **純粋性** レンダーと state の初期化関数・更新関数は、同じ入力から同じ結果を返し、やり直されても破棄されても外部に変更を残さない。呼び出すメソッド、getter、クロージャの中まで確認する。メモ化のキャッシュが破棄されても正しく動くようにする。
2. **表示の履歴** 前回の表示を次の入力に使うなら、履歴は React の state に持つ。レンダー中に ref に書き込まない。A → B → C の更新で、B がコミットされたら C から見た前回は B、破棄されたら A になることをテストする。
3. **Effect の依存** 再同期の条件は[依存配列](memo-lint.md#no-effect-derived-dependencies)に残す。[custom hook に渡す引数](memo-lint.md#手動メモの依存配列)も確認する。接続時の通知に使うテーマなど、イベント発生時に最新のコミット済みの値を読むだけなら [`useEffectEvent`](https://react.dev/reference/react/useEffectEvent)（React 19.2 以降）を使う。返された関数は Effect 内から呼び、依存配列に含めない。依存を隠すために値を ref にコピーしない。
4. **接続・購読・送信** Effect 内か受け取り側で[同期対象の差分を調べる](memo-lint.md#再取得や再接続が増えたら)。無関係な更新で再接続・再購読・再送が起きないことをテストする。ユーザー操作による送信はイベントハンドラで行う。
5. **DOM 操作** ref の取り付け → 解除 → 再取り付けで登録が重複しないように後始末する。フォーカスやスクロールのきっかけはユーザー操作か明示的な状態の変化にする。
6. **リスト** `rows.map(row => <Row key={row.id} row={row} />)` のように、[行コンポーネントを呼び出す側](memo-lint.md#no-unstable-jsx-map-props)で `map` が直接返す要素に安定した一意の `key` を付ける。
7. **外部データ** [`useSyncExternalStore`](https://react.dev/reference/react/useSyncExternalStore) などで変更を購読する。プリミティブか、内容が変わったときだけ新しい参照になる不変のスナップショットを渡す。

## 変更後

[手で直す前に](selective-memo.md#直す順番) `npx oxlint --fix` を実行し、差分を確認して `npx oxlint` で再検査する。[残った報告](memo-lint.md)を直し、型検査・テスト・Vite ビルドを通す。
