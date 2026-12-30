# 同じコードを 2 つの設定で直した結果

比較の対象は、メモ化が消えた計算。どちらも [同じ手順](selective-memo.md) で修正する。関数の境界が変わると、同じ計算でも Compiler が生成する比較条件は変わり得る。

## 公開アプリでの再検査

| 入力     | 設定      | 消失の報告（修正前 → 後） | 手動メモ禁止の報告（修正後） | 全ルールの報告（修正後） | 2 回目の変更ファイル |
| -------- | --------- | ------------------------: | ---------------------------: | -----------------------: | -------------------: |
| Kanban   | selective |                     0 → 0 |                            0 |                        9 |                    0 |
| Kanban   | forbid    |                     0 → 0 |                            1 |                       10 |                    0 |
| OpenTodo | selective |                  164 → 69 |                            3 |                    4,405 |                    0 |
| OpenTodo | forbid    |                  164 → 69 |                          627 |                    4,992 |                    0 |

OpenTodo の消失はどちらも 101 ファイルから 54 ファイルに減った。1 回の修正で複数の報告が消えることがある。例えば同じ分割代入を指す 2 件には 1 回の修正で足りる。一方、空配列を作って hook の前後で `push` する `usePhoneListActions` では、初期化だけをキャッシュすると前回の要素を再利用しかねない。配列の組み立て全体をまとめる手直しが必要になる。

全ルールでは OpenTodo の `forbid` が 587 件多い。手動メモの禁止が 624 件多く、残す手動メモの検査が 37 件少ない。既存の `useMemo` や `useCallback` を安全に外せなければ、`forbid` では手で直す。診断件数と変更箇所数は一致しない。各アプリにはライブラリの hook の契約未設定など、両設定に共通する報告もある。

## どこまで同じ条件になるか

**Kanban** の原文は両方で同じ手動メモが 1 個外れ、修正後のソースは一致した。消失がないため、別途 `BoardColumn` で列ごとに絞り込む例と、検索を加えた例も比較した。各例の消失は両方で 1 → 0 件。上の表には含めていない。

| 計算                                                           | 両方の生成コードで比較する入力 |
| -------------------------------------------------------------- | ------------------------------ |
| `tasks = allTasks.filter(task => task.columnId === column.id)` | `allTasks`, `column.id`        |
| `tasksIds = tasks.map(task => task.id)`                        | `tasks`                        |
| 検索を加えた例の `visible`                                     | `needle`, `tasks`              |
| 検索後の `tasksIds`                                            | `visible`                      |

`useSortable` の引数でも必ず `column.id` を読む。そこで `forbid` は `useBoardColumnTasks(allTasks, column.id)` を作る。列のタイトルだけが変わっても絞り込みは再実行されない。

**OpenTodo** の両方で直接修正した 84 箇所について、修正後の生成コードを比較した。

| 箇所数 | 比較結果                                                                          |
| -----: | --------------------------------------------------------------------------------- |
|     74 | 直接比較する入力が一致した。                                                      |
|      6 | `forbid` に安定した入力の比較が増えた。入力元までたどると同じ条件になる。         |
|      3 | `forbid` はオブジェクト全体を比較し、関係のないプロパティの変更でも再計算し得る。 |
|      1 | `selective` の宣言移動で、別の計算の入力も比較するようになった。                  |

- **安定した入力**。追加の比較は `BoardView.touched`、`DashboardView.focusPanel`、`LabelRow.move` の ref オブジェクト、`BoardView.names` のモジュールに移された関数 `nameOf`、`ScheduleSheet.relative` と `SectorChoice.current` の初回だけ計算する `today`。同じマウント中にキャッシュが保たれる限り、これらだけで再計算は起きない。比較自体は増える。
- **条件付きで読む値**。`useTaskFacts.details` は `m.solo` と `m`、同じ hook の `where` は `props.parent?.title` と `props`、`DisplayOptionsBody.fieldOptions` は `value.sortBy` と `value` の差がある（順に `selective`、`forbid`）。呼び出し元で条件を満たしたときだけ読む値を常に引数として評価すると、元は読まなかった場合にもアクセスする。今の自動修正ではその変換を見送る。すべての custom hook に必要な差ではない。
- **宣言移動**。`RoutineRow.missing` を `useMemo` で包む案では、その宣言のキャッシュを生成コードから確認できなかった。`selective` は宣言を移動し、`online` や `onEdit` などを含む 16 入力を比較する。`forbid` の `useRoutineRowMissing` では `catalogue`、`project`、`rule` の 3 入力に分かれた。

## 旧版で報告がなかったファイル

同じ設定で v0.7.0 の全ルールが 0 件だったファイルを抽出し、修正前の原文を再検査した。

| 入力     | selective の対象 | forbid の対象 | 更新で新たに報告されたファイル |
| -------- | ---------------: | ------------: | -----------------------------: |
| Kanban   |               11 |            11 |                         両方 0 |
| OpenTodo |            2,122 |         2,092 |                         両方 0 |

別に、`useEffect as observe` と `useInsertionEffect` でそれぞれ props の依存を一つ落とした例も検査した。`forbid` は 2 ファイル合計で 0 → 2 件、`selective` は 2 → 2 件。更新時に `forbid` で発生し得る [Effect の依存漏れ](selective-memo.md#設定と移行) は自動で書き換えない。

## 比較方法と範囲

- [Kanban の src](https://github.com/Georgegriff/react-dnd-kit-tailwind-shadcn-ui/tree/3e1dbb0b872125191d5f9c3686060f64d304b99e/src) の 15 ファイルと [OpenTodo の web/src](https://github.com/OpenTodoApp/OpenTodo/tree/011971d449a3f7739f497e57e033ede1a2e1f28e/web/src) の 3,183 ファイル。宣言ファイルを除く TypeScript が対象。テストや Storybook も含む。各アプリのロックファイルで依存を導入し、Kanban は TypeScript 7 用に tsconfig の `baseUrl` を外した。
- モードごとに同じ原文から始め、`directories: ["src"]` と `manualMemoization` を指定。独自の契約やルールの上書きなしで `reactMemoLint()` だけを使用。Oxlint 1.99.0 で通常検査、`--fix`、修正後の通常検査、再度の `--fix` を実行。修正 1 回目と 2 回目の `src` の全ファイルを SHA-256 で照合した。
- 最初の修正プレビューが指す計算をファイル、関数、宣言名または return で対応付け、修正後のファイルを再コンパイルした。新しい hook では戻り値のキャッシュの比較条件を呼び出し元の引数に戻して比較した。別の計算や JSX への波及、アプリの操作時の実行回数や速度はこの集計の対象外。
