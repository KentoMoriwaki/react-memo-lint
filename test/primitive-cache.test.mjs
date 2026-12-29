import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeSource } from "react-memo-lint/analysis";
import { transformSync } from "../compiler/index.js";
import { compileSource } from "../dist/compile.js";

// Run only the fixed examples below. Keep one cache across calls and return
// JSX props so we can observe callback identity independently of React.
function example(params, body, format = (a) => (a == null ? a : a.trim())) {
  const source = `import { useMemo } from "react";
    import { fmt, calc, close } from "./lib";
    export function Panel({${params}}) {
      ${body}
    }`;
  const file = "panel.tsx";
  const [fn] = analyzeSource(file, source).functions;
  assert.deepEqual(fn.dropped, []);
  const { code } = compileSource(file, source);
  const js = transformSync("panel.jsx", code, { jsx: { runtime: "classic", pragma: "h" } });
  assert.deepEqual(js.errors, []);
  const load = new Function(
    "_c",
    "h",
    "fmt",
    "calc",
    "close",
    js.code.replace(/^import .*$/gm, "").replace("export function Panel", "function Panel") +
      "\nreturn Panel;",
  );
  const cache = Array(fn.memoSlots).fill(Symbol.for("react.memo_cache_sentinel"));
  const calls = { fmt: 0, calc: 0 };
  const render = load(
    () => cache,
    (_, props) => props,
    (a) => {
      calls.fmt++;
      return format(a);
    },
    (key) => {
      calls.calc++;
      return key;
    },
    (...values) => values,
  );
  const row = (name) => fn.computations.find((r) => r.name === name);
  return { render, calls, row };
}

test("a separate consumer guard does not imply the producer is still cached", () => {
  for (const [kind, expressions] of Object.entries({
    shared: [
      "fmt(a)",
      "fmt(a) as string",
      "fmt(a) satisfies string",
      'fmt(a) ?? ""',
      'fmt(a) || ""',
      "fmt(a).toString()",
      "fmt(a).length",
      "JSON.stringify(fmt(a))",
    ],
    split: [
      "String(fmt(a))",
      "`${fmt(a)}`",
      "Boolean(fmt(a))",
      "!!fmt(a)",
      "Number(fmt(a))",
      "+fmt(a)",
      "fmt(a) != null",
      "typeof fmt(a)",
      'String(fmt(a) ?? "")',
    ],
    uncached: ['fmt(a) + ""', "fmt(a) ? true : false"],
  })) {
    for (const expr of expressions) {
      const { render, calls, row } = example(
        "a,b",
        `
        const key = ${expr};
        const x = calc(key, b);
        return <div x={x} />;
      `,
      );
      assert.deepEqual(row("x").inputs, kind === "shared" ? ["a", "b"] : ["b", "key"], expr);
      render({ a: "1", b: 1 });
      render({ a: "1", b: 2 });
      render({ a: "1", b: 2 });
      render({ a: " 1", b: 2 }); // Same fmt result
      assert.deepEqual(
        calls,
        {
          shared: { fmt: 3, calc: 3 },
          split: { fmt: 2, calc: 2 },
          uncached: { fmt: 4, calc: 2 },
        }[kind],
        expr,
      );
    }
  }
});

const conversions = [
  ["v === undefined ? undefined : String(v)", undefined],
  ['String(v) as "x" | "y"', "y"],
  ["v == null ? null : String(v)", null],
  ["v === undefined ? undefined : (String(v) as typeof v)", undefined],
];

function conversionExample(expr) {
  return example(
    "a,b",
    `
      const v = fmt(a);
      const key = ${expr};
      const x = calc(key, b);
      return <div x={x} />;
    `,
  );
}

test("guarded and literal conversions preserve the value and cache both calls", () => {
  for (const [expr, value] of conversions) {
    const { render, calls, row } = conversionExample(expr);
    assert.deepEqual(row("v").inputs, ["a"], expr);
    assert.deepEqual(row("x").inputs, ["b", "key"], expr);
    assert.equal(render({ a: "x", b: 1 }).x, "x");
    assert.equal(render({ a: " x", b: 1 }).x, "x");
    assert.equal(render({ a: " x", b: 2 }).x, "x");
    assert.deepEqual(calls, { fmt: 2, calc: 2 }, expr);
    assert.equal(render({ a: value, b: 2 }).x, value, expr);
  }
});

test("short-circuiting keeps a shared cache and choosing between literals loses the producer cache", () => {
  for (const [expr, inputs, expected] of [
    ["v && String(v)", ["a", "b"], { fmt: 2, calc: 2 }],
    ['v === "x" ? "x" : "y"', ["b", "key"], { fmt: 3, calc: 2 }],
  ]) {
    const { render, calls, row } = conversionExample(expr);
    assert.deepEqual(row("x").inputs, inputs, expr);
    for (const b of [1, 2, 2]) render({ a: "x", b });
    assert.deepEqual(calls, expected, expr);
  }
});

test("an 18-input outer guard can forward a callback from a 4-input inner guard", () => {
  const extra = Array.from({ length: 11 }, (_, i) => "p" + i);
  for (const [init, arg, captured, split] of [
    ["fmt(a)", "key", "key", false],
    ["fmt(a)", "key", "String(key)", false],
    ["String(fmt(a))", "key", "key", true],
    ["useMemo(() => fmt(a), [a])", "key", "key", true],
    ["`${fmt(a)}`", "key", "key", true],
    ["fmt(a)", "String(key)", "key", true],
  ]) {
    const { render, calls, row } = example(
      `a,b,c,d,events,id,view,${extra}`,
      `
      const selected = events.find(e => e.id === id);
      const key = ${init};
      function closeEvent() { return close(${captured}, b, c, d); }
      const x = calc(${arg}, selected, view, ${extra});
      return <div x={x} onClose={closeEvent} />;
    `,
    );
    assert.equal(row("x").inputs.length, 18);
    assert.equal(row("closeEvent").guardId === row("x").guardId, !split);
    if (split) assert.deepEqual(row("closeEvent").inputs, ["b", "c", "d", "key"]);
    const props = { a: "A", b: "B", c: "C", d: "D", events: [{ id: 1 }], id: 1, view: "day" };
    const first = render(props).onClose;
    const second = render({ ...props, view: "week" }).onClose;
    assert.equal(first === second, split);
    assert.deepEqual(calls, { fmt: split ? 1 : 2, calc: 2 });
    const third = render({ ...props, a: "Z" }).onClose;
    assert.notEqual(second, third);
    assert.deepEqual(third(), ["Z", "B", "C", "D"]);
  }
});

test("two arguments can keep the callback in the same guard until both are converted", () => {
  for (const [key, label, split] of [
    ["key", "label", false],
    ["String(key)", "label", false],
    ["key", "String(label)", false],
    ["String(key)", "String(label)", true],
  ]) {
    const { render, row } = example(
      "a,b,c,d,view",
      `
      const key = fmt(a);
      const label = fmt(b);
      function closeEvent() { return close(key, label, c, d); }
      const x = calc(${key}, ${label}, view);
      return <div x={x} onClose={closeEvent} />;
    `,
    );
    const props = { a: "A", b: "B", c: "C", d: "D" };
    const day = render({ ...props, view: "day" });
    const week = render({ ...props, view: "week" });
    assert.equal(day.onClose === week.onClose, split);
    assert.deepEqual(
      row("closeEvent").inputs,
      split ? ["c", "d", "key", "label"] : ["a", "b", "c", "d", "view"],
    );
  }
});

test("changing the value can free an intervening comparison without moving it", () => {
  for (const [key, split] of [
    ["fmt(a)", false],
    ["String(fmt(a))", true],
  ]) {
    const { render, calls, row } = example(
      "a,b,view",
      `
      const key: string = ${key};
      const isDay = view === "day";
      const x = calc(key, b);
      return <div x={x} day={isDay} />;
    `,
    );
    assert.deepEqual(row("x").inputs, split ? ["b", "key"] : ["a", "b", "view"]);
    assert.equal(render({ a: "A", b: "B", view: "day" }).day, true);
    assert.equal(render({ a: "A", b: "B", view: "week" }).day, false);
    assert.deepEqual(calls, split ? { fmt: 1, calc: 1 } : { fmt: 2, calc: 2 });
  }
});

test("a primitive declaration fixes both kinds of unfrozen values before moving or extracting", () => {
  function panel(declarations) {
    const source = `import { useState } from "react";
      import { fmt, calc, read } from "./lib";
      export function Panel({a}) {
        ${declarations}
        const result = calc(key, b);
        return <div>{result}</div>;
      }`;
    return analyzeSource("panel.tsx", source).functions[0];
  }
  for (const [initial, fallback] of [
    ["0", "hook の後に移して"],
    ["read(key)", '"use memo"'],
  ]) {
    const hook = `const [b] = useState(${initial});`;
    const before = panel(`const key = fmt(a); ${hook}`);
    assert.equal(before.dropped.length, 1);
    const { message } = before.dropped[0];
    assert.match(message, /String\(\).*Number\(\).*Boolean\(\)/);
    assert.ok(message.indexOf("String()") < message.indexOf(fallback));

    for (const declaration of [
      "const key = String(fmt(a));",
      ...conversions.map(([expr]) => `const v = fmt(a); const key = ${expr};`),
    ]) {
      const fixed = panel(`${declaration} ${hook}`);
      assert.deepEqual(fixed.dropped, [], declaration);
      assert.deepEqual(fixed.computations.find((r) => r.name === "result").inputs, ["b", "key"]);
    }
  }
  const moved = panel("const [b] = useState(0); const key = fmt(a);");
  assert.deepEqual(moved.dropped, []);
  for (const name of ["key", "result"]) {
    assert.deepEqual(moved.computations.find((r) => r.name === name).inputs, ["a", "b"]);
  }
});

test("extracting just one intermediate can introduce a dropped scope", () => {
  function dropped(body, helper = "") {
    const source = `import { fmt, calc, extra } from "./lib";
      ${helper}
      export function Panel({a,b,c}) {
        ${body}
        const result = calc(key, b, value);
        return <div>{result}</div>;
      }`;
    return analyzeSource("panel.tsx", source).functions.at(-1).dropped;
  }
  const helper = 'function useKey(a) { "use memo"; return fmt(a); }';
  const value = "const value = extra(c);";
  const hook = "const key = useKey(a);";
  assert.deepEqual(dropped(value + "const key = fmt(a);"), []);
  const extracted = dropped(value + hook, helper);
  assert.equal(extracted.length, 1);
  assert.match(extracted[0].message, /value.*useKey[^]*hook の後に移して/);
  assert.deepEqual(dropped(hook + value, helper), []);
});

test("type-preserving conversions and useMemo cache both sides of the same boundary", () => {
  for (const [kind, format] of [
    ["String", (a) => a.trim()],
    ["Number", (a) => Number(a)],
    ["Boolean", (a) => a.trim() === "1"],
  ]) {
    const traces = [];
    for (const expr of [`${kind}(fmt(a))`, "useMemo(() => fmt(a), [a])"]) {
      const { render, calls, row } = example(
        "a,b",
        `
        const key = ${expr};
        const x = calc(key, b);
        return <div x={x} />;
      `,
        format,
      );
      assert.deepEqual(row("x").deps, ["b", "key"]);
      const trace = [];
      for (const [a, b] of [
        ["1", 1],
        ["1", 2],
        ["1", 2],
        [" 1", 2],
        ["2", 2],
      ]) {
        assert.equal(render({ a, b }).x, format(a));
        trace.push({ ...calls });
      }
      assert.deepEqual(calls, { fmt: 3, calc: 3 });
      traces.push(trace);
    }
    assert.deepEqual(traces[0], traces[1], kind);
  }
});
