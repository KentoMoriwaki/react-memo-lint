import assert from "node:assert/strict";
import { test } from "node:test";
import { compileSource } from "../dist/compile.js";
import { analyze } from "../dist/memo-lint/analyze.js";
import { analyzeSource } from "react-memo-lint/analysis";

function lintDiagnostics(filename, text) {
  const result = compileSource(filename, text, { memoIr: true, sourcemap: true });
  return analyze(filename, text, result, undefined)
    .filter((finding) => finding.rule === "no-dropped-memoization")
    .map(({ rule, loc, message }) => ({ rule, loc, message }));
}

test("a compiled function can lose a scope without losing its other caches", () => {
  const source = [
    'import { useState } from "react";',
    "export function useCanvas(entries: string[]) {",
    "  const files = canvasFiles(entries);",
    "  const [placed] = useState(0);",
    "  return { files, rects: layoutCards(files, placed) };",
    "}",
  ];
  const inspectCanvas = () => analyzeSource("canvas.tsx", source.join("\r\n")).functions[0];
  const diagnostics = () => lintDiagnostics("canvas.tsx", source.join("\r\n"));
  const fn = inspectCanvas();
  assert.equal(fn.status, "compiled");
  assert.deepEqual(fn.dropped, diagnostics());
  assert.equal(fn.dropped.length, 1);
  assert.equal(fn.dropped[0].loc.line, 3);
  assert.match(
    fn.dropped[0].message,
    /useState.*layoutCards.*\n.*入力.*\n再計算.*\n.*子コンポーネントにまとめてください。\n\[手順 3\].*selective-memo\.md$/s,
  );
  assert.ok(fn.computations.some((cache) => cache.name === "return" && cache.condition));
  assert.deepEqual(fn.computations.find((row) => row.name === "return").inputs, [
    "files",
    "layoutCards(…)",
  ]);
  assert.ok(!fn.computations.some((row) => row.name === "files"));
  assert.ok(!fn.computations.some((row) => row.name === "placed"));
  [source[2], source[3]] = [source[3], source[2]];
  const moved = inspectCanvas();
  assert.deepEqual(moved.dropped, []);
  assert.deepEqual(diagnostics(), []);
  assert.deepEqual(moved.computations.find((row) => row.name === "files").deps, [
    "entries",
    "placed",
  ]);
});

test("keeps separate lint messages for each root and attaches them to the right function", () => {
  const source = `import { useState } from "react";
    function Good(){return <div/>}
    function useCanvas(entries) {
      const files = canvasFiles(entries);
      const cards = canvasCards(entries);
      const [placed] = useState(0);
      return combine(files, cards, placed);
    }`;
  const diagnostics = lintDiagnostics("example.tsx", source);
  assert.equal(diagnostics.length, 2);
  const [good, canvas] = analyzeSource("example.tsx", source).functions;
  assert.deepEqual(good.dropped, []);
  assert.deepEqual(canvas.dropped, diagnostics);
});

test("only actual outcomes, keyed by UTF-16 function starts, without IR or policy findings", () => {
  const text = `/* 日本語🌏 */ const Good=()=> <div/>; function useEmpty(){return {}}
    function Broken(obj){obj.x = 1;return <div>{obj.x}</div>}
    function Off(){"use no memo";return <div/>}`;
  const result = analyzeSource("demo.jsx", text);
  assert.equal(result.status, "ok");
  assert.deepEqual(
    result.functions.map((fn) => [fn.start, fn.status]),
    [
      [text.indexOf("()=>"), "compiled"],
      [text.indexOf("function Broken"), "bailout"],
      [text.indexOf("function Off"), "optedOut"],
    ],
  );
  assert.equal(result.functions[1].loc.line, 2);
  assert.equal(result.functions[2].reason, "use no memo");
  assert.doesNotMatch(JSON.stringify(result), /memoIr|ruleId|no-manual/);
  assert.equal(analyzeSource("broken.tsx", "function Bad(").status, "error");
});

test("guard identity, nesting and comparison inputs survive source mapping", () => {
  const source = `export function Dashboard({items,query,theme}){
    const active = filter(items,query);
    const rows = active.map(format);
    const onSelect = () => select(query);
    return (
      <main className={theme}>
        <Header title="Inbox" />
        <List rows={rows} onSelect={onSelect} />
        <footer>{items.length}</footer>
      </main>
    );
  }`;
  const rows = analyzeSource("demo.tsx", source).functions[0].computations;
  const byName = Object.fromEntries(rows.map((row) => [row.name, row]));
  assert.equal(byName.active.guardId, byName.rows.guardId);
  assert.notEqual(byName.active.guardId, byName.onSelect.guardId);
  assert.equal(byName.onSelect.unit, "function");
  assert.equal(byName.return.guardId, byName["<main>"].guardId);
  assert.deepEqual([byName.return.line, byName.return.endLine], [5, 11]);
  assert.equal(byName["<Header>"].initialOnly, true);
  assert.deepEqual(byName.return.inputs, [
    byName["<List>"].guardId,
    byName["<footer>"].guardId,
    "theme",
  ]);
});

test("a cached function declaration maps back from its generated alias", () => {
  const source = `export function A({ id, onPick }: { id: string; onPick: (id: string) => void }) {
    const [n, setN] = useState(0);
    function pick() {
      onPick(id);
      setN(n + 1);
    }
    return <button onClick={pick}>{n}</button>;
  }`;
  const rows = analyzeSource("app.tsx", source).functions[0].computations;
  const callbacks = rows.filter((row) => row.unit === "function");
  assert.deepEqual(
    callbacks.map((row) => row.name),
    ["pick"],
  );
  const [pick] = callbacks;
  assert.equal(pick.start, source.indexOf("pick()"));
  assert.deepEqual([pick.line, pick.endLine], [3, 6]);
  assert.deepEqual(pick.inputs, ["id", "n", "onPick"]);
  assert.deepEqual(pick.deps, pick.inputs);
  const button = rows.find((row) => row.name === "<button>");
  assert.notEqual(pick.guardId, button.guardId);
  assert.deepEqual(button.inputs, ["n", "pick"]);
});

test("shared guards include function declarations assigned directly or via a helper", () => {
  for (const [declarations, shared] of [
    [
      `const handlers = [];
      function closeEvent() { close(handlers); }`,
      ["closeEvent", "retry"],
    ],
    [
      `function closeEvent() { close(); }
      const handlers = [];`,
      ["retry"],
    ],
  ]) {
    const source = `function Demo({mutations, name}) {
      ${declarations}
      function retry() { mutations.retry(closeEvent); }
      handlers.push(closeEvent, retry);
      return <X handlers={handlers} onClose={closeEvent} onRetry={retry} name={name}/>;
    }`;
    const rows = analyzeSource("demo.tsx", source).functions[0].computations;
    const handlers = rows.find((row) => row.name === "handlers");
    const callbacks = rows.filter((row) => row.unit === "function");
    assert.deepEqual(
      callbacks.map((row) => row.name),
      ["closeEvent", "retry"],
    );
    const group = callbacks.filter((row) => row.guardId === handlers.guardId);
    assert.deepEqual(
      group.map((row) => row.name),
      shared,
    );
    for (const row of group) {
      assert.equal(row.condition, handlers.condition);
      assert.deepEqual(row.inputs, ["mutations"]);
      assert.deepEqual(row.deps, ["mutations"]);
    }
  }
});

test("a JSX label compares the conditional result separately from its inputs", () => {
  const source = `function Status({loading, current}) {
    return (
      <div>
        <span>
          {loading ? "解析中..." : current ? label(current) : "未確認"}
        </span>
      </div>
    );
  }`;
  const rows = analyzeSource("status.tsx", source).functions[0].computations;
  const conditional = rows.find((row) => row.unit === "conditional");
  const span = rows.find((row) => row.name === "<span>");
  assert.equal(conditional.start, source.indexOf("loading ?"));
  assert.deepEqual([conditional.line, conditional.endLine], [5, 5]);
  assert.deepEqual(conditional.inputs, ["current", "loading"]);
  assert.deepEqual(span.inputs, [conditional.guardId]);
  assert.notEqual(span.guardId, conditional.guardId);
});

test("unnamed results can be distinguished from a user variable named t1", () => {
  const source = "function Name({t1}) { return <span>{format(t1)}</span> }";
  const rows = analyzeSource("name.tsx", source).functions[0].computations;
  const call = rows.find((row) => row.unit === "expression");
  assert.equal(call.start, source.indexOf("format"));
  assert.deepEqual(call.inputs, ["t1"]);
  assert.deepEqual(rows.find((row) => row.name === "<span>").inputs, [call.guardId]);
});

test("a cached conditional owns its fragment, including the mapped button callback", () => {
  const source = `function Panel({loading,current,failure,messages,onJump}) {
  return <section>
    {!loading && !current ? (
      <>
        {failure ? <p>{failure}</p> : null}
        {messages.length ? <p>Diagnostics</p> : null}
        {messages.map((message,i) => (
          <button key={i} onClick={()=>onJump(message.line)}>
            {message.text}
          </button>
        ))}
      </>
    ) : null}
  </section>
}`;
  const rows = analyzeSource("panel.tsx", source).functions[0].computations;
  const [id] = rows.find((row) => row.name === "<section>").inputs;
  const sites = rows.filter((row) => row.guardId === id);
  assert.equal(sites.length, 1);
  const [condition] = sites;
  assert.equal(condition.unit, "conditional");
  assert.equal(condition.start, source.indexOf("!loading"));
  assert.deepEqual([condition.line, condition.endLine], [3, 13]);
  assert.deepEqual(condition.inputs, ["current", "failure", "loading", "messages", "onJump"]);
});

test("a fragment with independently cached children does not group them together", () => {
  const source = "function Pair({a,b}) {return <main>{<><A x={a}/><B x={b}/></>}</main>}";
  const rows = analyzeSource("pair.tsx", source).functions[0].computations;
  const a = rows.find((row) => row.name === "<A>");
  const b = rows.find((row) => row.name === "<B>");
  assert.notEqual(a.guardId, b.guardId);
  assert.deepEqual(rows.find((row) => row.name === "<main>").inputs, [a.guardId, b.guardId]);
});

test("JSX and TSX keep the same dropped diagnostics and cache mappings", () => {
  const source = `import { useState } from "react";
    function App({entries}) {
      const files = canvasFiles(entries);
      const [placed] = useState(0);
      return <div>{layoutCards(files, placed)}</div>;
    }`;
  const jsx = analyzeSource("app.jsx", source).functions[0];
  const tsx = analyzeSource("app.tsx", source).functions[0];
  assert.equal(tsx.dropped.length, 1);
  assert.deepEqual(jsx.dropped, tsx.dropped);
  assert.ok(jsx.computations.some((row) => row.name === "<div>"));
  assert.deepEqual(jsx.computations, tsx.computations);
});

test("a separately cached inline handler supplies the button's guard input", () => {
  for (const handler of [
    "() => onClick()",
    "function () { return onClick() }",
    "() => <Icon action={onClick}/>",
    "useCallback(() => onClick(), [onClick])",
  ]) {
    const source = `function App({label,onClick}) {
      return <button onClick={${handler}}>{label}</button>
    }`;
    const rows = analyzeSource("app.tsx", source).functions[0].computations;
    const button = rows.find((row) => row.name === "<button>");
    const callback = rows.find((row) => row.unit === "function");
    assert.ok(callback, handler);
    assert.equal(
      callback.start,
      source.indexOf(handler.startsWith("useCallback") ? "() =>" : handler),
    );
    assert.deepEqual(callback.inputs, ["onClick"]);
    assert.notEqual(button.guardId, callback.guardId);
    assert.deepEqual(button.inputs, ["label", callback.guardId]);
  }
});

test("a lifted expression is compared by its result and keeps its dependencies", () => {
  for (const [expression, deps] of [
    ["a === b", ["a", "b"]],
    ["a + b === c", ["a", "b", "c"]],
    ["a?.x ?? b", ["a?.x", "b"]],
    ["a.toUpperCase() === b", ["a", "b"]],
  ]) {
    const source = `function App({a,b,c}) { return <A selected={${expression}}/> }`;
    const rows = analyzeSource("app.tsx", source).functions[0].computations;
    const selected = rows.find((row) => row.name === "<A>");
    assert.deepEqual(selected.inputs, [expression]);
    assert.deepEqual(selected.deps, deps);
  }
});
