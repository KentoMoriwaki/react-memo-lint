// 直す前（*Before と limits.tsx）は、期待したルールと種類で報告される。
// 直した後（*After、*Ok、補助の関数）は、報告 0 件で、コンパイルに成功している。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { test } from "node:test";
import babel from "@babel/core";
import { compileSource } from "../dist/compile.js";
import * as memoLint from "../dist/memo-lint/memo-lint.js";
import { replay } from "../dist/memo-lint/replay.js";
import { memoRules, selectionFindings } from "../dist/memo-lint/rules.js";
import { API } from "typescript/sync";
import { createFileSystemLayer } from "typescript/fs";
import { oxlint } from "./oxlint.mjs";

const contracts = {
  "use-lane#useLane": {
    returns: "unstable",
    reason: "毎回新しい object を返す",
    props: { promise: { returns: "stable" }, invalidate: { returns: "stable" } },
  },
  "react-router#useParams": {
    returns: "unstable",
    reason: "Route の外では毎回新しい {} を返す",
    props: { "*": { returns: "stable" } },
  },
  "some-ui#useRender": { returns: "unstable", reason: "element を毎回作る" },
  "react-hook-form#useForm": {
    returns: "unstable",
    props: {
      register: { returns: "stable" },
      control: { returns: "stable" },
      handleSubmit: { returns: "stable" },
      watch: { returns: "stable" },
    },
  },
  "react-hook-form#useWatch": { returns: "stable" },
  "@tanstack/react-table#useReactTable": { returns: "stable" },
  "@tanstack/react-virtual#useVirtualizer": { returns: "stable" },
};

// 関数 → 期待する報告（rule/kind）。ここにない関数は、報告 0 件でなければならない
const expected = {
  "hook-order.tsx": {
    useCanvasBefore: ["no-dropped-memoization/unfrozen-across-hooks"],
    useCreatingBefore: ["no-dropped-memoization/unfrozen-across-hooks"],
    useToolbarBefore: ["no-dropped-memoization/unfrozen-across-hooks"],
    SpaceBefore: ["no-dropped-memoization/hoisted-hook-value"],
    useSelectionBefore: ["no-dropped-memoization/unfrozen-hook-input"],
    ExplorerBefore: ["no-dropped-memoization/ref-across-hooks"],
    SearchBefore: ["no-dropped-memoization/use-in-expression"],
    MaterialBefore: ["no-dropped-memoization/unfrozen-hook-input"],
    MenuButtonBefore: ["no-dropped-memoization/rest-param-across-hooks"],
    SpaceTwoBefore: [
      "no-dropped-memoization/hoisted-hook-value",
      "no-dropped-memoization/hoisted-hook-value",
    ],
    HoistedFnBefore: ["no-dropped-memoization/hoisted-declaration"],
    TreeFocusBefore: ["no-dropped-memoization/ref-across-hooks"],
    SidePanelBefore: [
      "no-dropped-memoization/unfrozen-across-hooks",
      "no-dropped-memoization/unfrozen-across-hooks",
    ],
  },
  "compile.tsx": {
    useVisibleBefore: ["require-compilation/hook-not-compiled"],
    ListBefore: ["no-bailout/frozen-value-mutated"],
    HoistedRefBefore: ["no-bailout/used-before-declaration"],
  },
  "selection.tsx": {
    Waiting: ["require-compilation/not-selected"],
    Loading: ["require-compilation/not-selected"],
    ObservedInner: ["require-compilation/not-selected"],
    "(anonymous)": ["require-compilation/not-selected"],
    Empty: ["require-compilation/not-selected"],
    "panes.waiting": ["require-compilation/not-selected"],
  },
  "selection-after.tsx": {},
  "manual-memo.tsx": {
    ExtraBefore: ["no-bailout/memo-extra-dependency"],
    MissingBefore: ["no-bailout/memo-missing-dependency"],
  },
  "compile-optout.tsx": {},
  "hook-result.tsx": {
    LaneBefore: ["require-hook-destructuring/destructure-result"],
    StateBefore: ["require-hook-destructuring/destructure-result"],
    ParamsBefore: ["require-hook-destructuring/destructure-result"],
    RenderBefore: ["no-unstable-hook-input/used-as-input"],
    NoContractCase: ["require-hook-contract/library-hook"],
    LaneMemberBefore: ["require-hook-destructuring/destructure-result"],
    LaneMethodBefore: ["require-hook-destructuring/destructure-result"],
    ToastCase: ["require-hook-contract/library-hook"],
  },
  "limits.tsx": {
    L01Table: ["no-bailout/incompatible-library"],
    L02Virtual: ["no-bailout/incompatible-library"],
    L03FormWatch: ["no-bailout/incompatible-library"],
    L17PassRefToFn: ["no-bailout/ref-passed-to-function"],
    L44bChildWritesRefPropNoSuffix: ["no-bailout/unrecognized-ref"],
    L08Getter: ["no-bailout/unsupported-syntax"],
    L11LocalClass: ["no-bailout/unsupported-syntax"],
    L15UseInLoop: ["no-dropped-memoization/use-in-loop"],
  },
  "limits-after.tsx": {},
};

const sources = Object.fromEntries(
  Object.keys(expected).map((name) => [
    name,
    readFileSync(new URL(`fixtures/${name}.txt`, import.meta.url), "utf8"),
  ]),
);
const optOuts = {
  "compile.tsx": ["useCountBefore", "useNoForgetBefore"],
  "compile-optout.tsx": ["OptOutFile"],
};
const compiled = new Map();
function lint() {
  const linter = memoLint.createMemoLint({ babel, contracts });
  const files = Object.keys(sources).map((name) => `/${name}`);
  const api = new API();
  const snapshot = api.createSnapshot({
    fileSystem: createFileSystemLayer(files.map((file) => [file, sources[basename(file)]])),
    createPrograms: [{ rootFiles: files, compilerOptions: { noLib: true, types: [] } }],
  });
  const program = snapshot.operation.createdPrograms[0];
  const selection = [];
  for (const [name, source] of Object.entries(sources)) {
    const { events } = compileSource(`/${name}`, source, { memoIr: true });
    replay(`/${name}`, events, linter.logger);
    selection.push(...selectionFindings(program, `/${name}`, events));
    assert.deepEqual(
      events.filter((e) => e.kind === "CompileSkip").map((e) => e.fnName),
      optOuts[name] ?? [],
    );
    compiled.set(
      name,
      new Set(events.filter((e) => e.kind === "CompileSuccess").map((e) => e.fnName)),
    );
  }
  snapshot.dispose();
  api.close();
  return linter
    .result({
      files,
      astFor: (file) =>
        babel.parseSync(sources[basename(file)], {
          filename: file,
          babelrc: false,
          configFile: false,
          parserOpts: { plugins: ["typescript", "jsx"] },
        }),
    })
    .findings.concat(selection);
}
const findings = lint();

for (const [name, functions] of Object.entries(expected)) {
  test(`${name}: every function is reported as expected, opts out or compiles cleanly`, () => {
    const actual = {};
    for (const f of findings.filter((f) => basename(f.file) === name))
      (actual[f.function ?? "(anonymous)"] ??= []).push(`${f.rule}/${f.kind}`);
    for (const kinds of [...Object.values(actual), ...Object.values(functions)]) kinds.sort();
    assert.deepEqual(actual, functions);
    for (const [, fn] of sources[name].matchAll(/^(?:export )?function ((?:use|[A-Z])\w*)\(/gm))
      if (!functions[fn] && !optOuts[name]?.includes(fn))
        assert.ok(compiled.get(name).has(fn), `${fn} was not compiled`);
  });
}

test("findings use listed kinds and say what was found, not how to fix it", () => {
  for (const f of findings) {
    assert.ok(memoLint.RULES[f.rule]?.includes(f.kind), `${f.rule}/${f.kind}`);
    assert.doesNotMatch(f.message, /してください/);
  }
});

test("one switch controls both the manual memo ban and migration advice", () => {
  const reports = oxlint(
    { "manual.tsx": sources["manual-memo.tsx"] },
    { manualMemoization: "forbid" },
    { "react-memo/no-manual-memoization": "off", "react-memo/memo-dependencies": "error" },
  );
  assert.ok(!reports.some((r) => r.rule === "no-manual-memoization"));
  assert.ok(reports.some((r) => r.rule === "memo-dependencies"));
});

test("the guide covers every public memo rule and its causes", () => {
  const docs = readFileSync(new URL("../docs/memo-lint.md", import.meta.url), "utf8");
  for (const [rule, kinds] of Object.entries(memoLint.RULES)) {
    const section = docs.split(`\n## ${rule}\n`)[1]?.split("\n## ")[0];
    assert.ok(section, rule);
    for (const kind of kinds) assert.ok(section.includes(`id="${kind}"`), kind);
  }
});

test("a bailout still reports the Compiler reason without a matching AST function or diagnostic", () => {
  const lint = memoLint.createMemoLint({ babel });
  const file = "/helper.tsx";
  const start = { line: 1, column: 18 };
  replay(
    file,
    [
      {
        kind: "PipelineError",
        fnLoc: { start },
        fnName: "helper",
        data: "Unknown Compiler limitation",
      },
    ],
    lint.logger,
  );
  const { findings } = lint.result({
    files: [file],
    astFor: () => babel.parseSync("function helper() {}", { babelrc: false, configFile: false }),
  });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, "no-bailout");
  assert.equal(findings[0].kind, "compiler-error");
  assert.deepEqual(findings[0].loc, start);
  assert.match(findings[0].message, /helper.*Unknown Compiler limitation/);
});

test("a compiled function without its snapshot is an error, not a clean result", () => {
  const { events } = compileSource("/a.tsx", "export const A = () => <p />;", { memoIr: true });
  const { logger } = memoLint.createMemoLint({ babel });
  assert.doesNotThrow(() => replay("/a.tsx", events, logger));
  for (const memoIr of [null, { ...events[0].memoIr, prunedScopes: undefined }])
    assert.throws(
      () => replay("/a.tsx", [{ ...events[0], memoIr }], logger),
      /no memoization snapshot/,
    );
});

test("Oxlint gives each custom rule its documented repair step and a working anchor", () => {
  const guide = readFileSync(new URL("../docs/memo-lint.md", import.meta.url), "utf8");
  const reports = oxlint(
    {
      "mixed.tsx": `import {useEffect, useMemo, useState} from "react";
import {useData} from "library";
import {useItems} from "ui";
import {fmt, calc} from "./lib";
// eslint-disable-next-line react-hooks/exhaustive-deps
export function View({a, items}) {
  const list = useMemo(() => items, [items]);
  const data = useData();
  const key = fmt(a);
  const pair = useState(0);
  const result = calc(key, pair[0]);
  const value = useItems();
  useEffect(() => log(value), [value, result]);
  return list.map(i => <Row key={i} value={{i}} data={data}/>);
}
export function Other(props) { props.x = 0; return <p/>; }
export function OptOut() { "use no memo"; return <p/>; }
export function useValue() { return null; }
export function Card({a,b,c}) {
  const item = fmt(a);
  const extra = fmt(c);
  const result = calc(item,b);
  return <div data-x={result} data-y={extra} />;
}`,
    },
    { manualMemoization: "forbid", contracts: { "ui#useItems": { returns: "unstable" } } },
    { "react-memo/no-wide-memo-scope": "error" },
  );
  const steps = new Map();
  for (const { rule, message } of reports) {
    if (!/^(no-|require-)/.test(rule)) continue;
    if (rule === "no-dropped-memoization") {
      assert.match(
        message,
        /\[手順 3\] 詳しい手順 → node_modules\/react-memo-lint\/docs\/selective-memo\.md$/,
      );
      steps.set(rule, "3");
      continue;
    }
    const [, step, anchor] =
      message.match(
        /\[手順 ([\d.]+)\] 修正前に読む → node_modules\/react-memo-lint\/docs\/memo-lint\.md#([a-z-]+)$/,
      ) ?? [];
    assert.ok(step, message);
    assert.doesNotMatch(message, /最小番号|全件再検査/);
    assert.equal(anchor, rule);
    const intro = guide.split(`## ${anchor}\n\n`)[1]?.split("\n")[0];
    assert.match(intro, /まとめて.*再検査/);
    if (!step.startsWith("1.")) assert.match(intro, /0 件.*増えたら戻す/);
    steps.set(rule, step);
  }
  const documented = [...guide.matchAll(/^\| ([\d.]+) +\| \[((?:no-|require-)[a-z-]+)\]/gm)];
  assert.equal(steps.size, 11);
  assert.deepEqual(steps, new Map(documented.map(([, step, rule]) => [rule, step])));
});

test("identify hook inputs and retain drops when moving the group would widen guards", () => {
  const values = `const one = build(a);
    const two = build(b);
    const three = build(c);`;
  const effect = `const label = format(title);
    useEffect(() => { notify(label); });`;
  function panel(body) {
    return `import { useEffect, useState } from "react";
      import { build, finish, format, notify } from "./lib";
      export function Panel({a, b, c, title}) {
        ${body}
        const result = finish(one, two, three);
        return <div>{result}</div>;
      }`;
  }
  const reports = oxlint(
    {
      "before.tsx": panel(values + effect),
      "after.tsx": panel(effect + values),
      "mixed.tsx": panel(
        values +
          effect.replace("format(title)", "format(one)") +
          "const [n] = useState(title ? format(two) : 0);",
      ),
    },
    { manualMemoization: "forbid" },
  );
  assert.deepEqual(
    reports.filter((r) => r.file === "after.tsx"),
    [],
  );
  const before = reports.filter((r) => r.file === "before.tsx");
  assert.equal(before.length, 3);
  for (const { rule, message } of before) {
    assert.equal(rule, "no-dropped-memoization");
    assert.match(message, /hook が読む宣言.*`label`.*依存は確認できません/);
    assert.match(message, /custom hook/);
    assert.doesNotMatch(message, /String\(\)|useMemo/);
  }

  // The callback captures a derived value, the next hook reads another one.
  const mixed = reports.filter((r) => r.file === "mixed.tsx").sort((a, b) => a.line - b.line);
  assert.equal(mixed.length, 3);
  assert.match(mixed[0].message, /hook `useEffect`（L\d+）の引数.*`one` を参照/);
  assert.match(mixed[1].message, /hook `useState`（L\d+）の引数.*`two` を参照/);
  assert.match(mixed[0].message, /one.*\[a\].*"use memo".*custom hook/);
  assert.match(mixed[1].message, /two.*\[b\].*"use memo".*custom hook/);
  assert.match(mixed[2].message, /`three` への依存は確認できません/);
  assert.ok(mixed.every((d) => !d.message.includes("--fix")));
});

test("Oxlint reports the same findings at the same places", () => {
  const order = (a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b));
  const reports = oxlint(sources, { contracts, manualMemoization: "forbid" });
  const first = reports.find(
    (m) => m.file === "hook-order.tsx" && m.rule === "no-dropped-memoization" && m.line === 12,
  );
  assert.match(first.message, /`files` の入力は cards、entries/);
  assert.match(first.message, /再計算の候補は files → rects（L14）[^]*rects → return（L15）/);
  assert.match(first.message, /--fix/);
  assert.doesNotMatch(first.message, /useMemo|useCallback|usePanelFiles/);
  assert.deepEqual(
    reports
      .filter((m) => m.rule === "no-compiler-opt-out")
      .map((m) => [m.file, m.line])
      .sort(order),
    [
      ["compile-optout.tsx", 1],
      ["compile.tsx", 17],
      ["compile.tsx", 40],
    ],
  );
  const manual = reports.filter((m) => m.rule === "no-manual-memoization");
  assert.deepEqual(
    manual.map((m) => m.line).sort((a, b) => a - b),
    [8, 21, 25, 31, 32, 42, 48, 53, 71, 76],
  );
  assert.deepEqual(
    manual
      .filter((m) => m.message.includes("useState"))
      .map((m) => m.line)
      .sort(),
    [31, 32, 53],
  );
  assert.deepEqual(
    manual.filter((m) => m.message.includes("比較関数")).map((m) => m.line),
    [71],
  );
  assert.ok(!reports.some((m) => m.rule === "memo-dependencies"));
  for (const f of findings) {
    assert.ok(
      reports.some(
        (m) =>
          m.file === basename(f.file) &&
          m.rule === f.rule &&
          m.line === (f.loc?.line ?? 1) &&
          m.message.includes(f.message.split("\n")[0]),
      ),
      f.message,
    );
  }
  assert.deepEqual(
    reports
      .filter((m) => Object.hasOwn(memoRules, m.rule))
      .map((m) => [m.file, m.rule, m.severity, m.line, m.column])
      .sort(order),
    findings
      .map((f) => [
        basename(f.file),
        f.rule,
        f.rule === "require-hook-contract" ? "warning" : "error",
        f.loc?.line ?? 1,
        (f.loc?.column ?? 0) + 1,
      ])
      .sort(order),
  );
});

test("unstable tuples must be destructured at the declaration, regardless of later reads", () => {
  const reports = oxlint({
    "state.tsx": `import React, {useState as useCount} from "react";
export function Counter() {
  const pair =
    useCount(0);
  const [count] = pair;
  const other = React.useState(0);
  const [first, ...rest] = useCount(0);
  const [, set] = useCount(0);
  const [typed] = useCount(0) as [number, Function];
  useCount(0);
  return <View count={count} value={other[0]} again={other[0]} />;
}`,
  })
    .filter((m) => m.rule === "require-hook-destructuring")
    .sort((a, b) => a.line - b.line);
  assert.deepEqual(
    reports.map((r) => [r.line, r.column]),
    [
      [3, 9],
      [6, 9],
      [7, 17],
    ],
  );
  assert.match(reports[0].message, /useState.*配列[^]*宣言時に分割代入/);
  assert.match(reports[2].message, /\.\.\.rest/);
});

test("contracts apply to local hooks by import path and exported name", () => {
  const session = { returns: "unstable", props: { user: { returns: "stable" } } };
  const files = {
    "app.tsx": `import { useSession as useProfile, useOther } from "@/hooks";
import { useSession, useStable } from "./hooks";
export function App() {
  const profile = useProfile();
  const user = useSession();
  const {user: viewer} = useProfile()!;
  const {user: current, ...rest} = useSession();
  const other = useOther();
  const stable = useStable();
  return <View user={user.user} profile={profile.user} other={other} stable={stable}/>;
}
export function Shadow({ useSession }) {
  const local = useSession();
  return <View local={local}/>;
}`,
  };
  const config = {
    aliases: { "@/": "src/" },
    contracts: {
      "@/hooks#useSession": session,
      "./hooks#useSession": session,
      "./hooks#useStable": { returns: "stable", props: session.props },
    },
  };
  const relevant = (rules) =>
    oxlint(files, config, rules).filter((m) =>
      ["require-hook-destructuring", "no-unstable-hook-input", "require-hook-contract"].includes(
        m.rule,
      ),
    );
  const reports = relevant().sort((a, b) => a.line - b.line);
  assert.deepEqual(
    reports.map((m) => [m.line, m.rule, m.severity]),
    [4, 5, 7].map((n) => [n, "require-hook-destructuring", "error"]),
  );
  assert.deepEqual(relevant({ "react-memo/require-hook-destructuring": "off" }), []);
});

test("direct uses, later destructuring and rest cannot bypass the declaration rule", () => {
  const reports = oxlint(
    {
      "direct.tsx": `import {useParams} from "react-router";
export function A() {
  const params = useParams();
  const {id} = params;
  const direct = useParams().id;
  const {id: other} = useParams();
  return <View params={useParams()} id={id} other={other} direct={direct}/>;
}`,
    },
    { contracts },
  );
  assert.deepEqual(
    reports
      .filter((m) => m.rule === "require-hook-destructuring")
      .map((m) => m.line)
      .sort(),
    [3, 5, 7],
  );
});

test("unstable references are checked at hook inputs, not at the child component boundary", () => {
  const files = {
    "view.tsx": `import { useEffect as effect } from "react";
import { useItems as useRows } from "./data";
export function Parent() {
  const items = useRows();
  const alias = items as Item[];
  const deps = [alias];
  useTrack(alias);
  effect(() => log(items), deps);
  useObserve({ items });
  useCount(items.length);
  return <Child items={items} onClick={() => log(items)} />;
}
function Child({items}) {
  useTrack(items);
  return <p>{items.length}</p>;
}
export function useView() {
  const items = useRows();
  return <Child items={items} />;
}
export function useCountOnly() {
  const items = useRows();
  return items.length;
}
export function Direct() {
  useTrack(useRows());
  return <Child items={useRows()} />;
}`,
  };
  const config = { contracts: { "./data#useItems": { returns: "unstable" } } };
  const reports = oxlint(files, config)
    .filter((r) => r.rule === "no-unstable-hook-input")
    .sort((a, b) => a.line - b.line);
  assert.deepEqual(
    reports.map((r) => r.line),
    [7, 8, 9, 26],
  );
  assert.match(reports[0].message, /useItems.*useTrack/);
  assert.match(reports[1].message, /useItems.*useEffect/);
  assert.match(reports[2].message, /useItems.*useObserve/);
});

test("a hook dependency is checked even when the effect also closes over the value", () => {
  const reports = oxlint(
    {
      "effect.tsx": `import {useEffect} from "react";
import {useRender} from "some-ui";
export function View({props}) {
  const element = useRender(props);
  useEffect(() => log(element), [element]);
  return <Child content={element}/>;
}`,
    },
    { contracts },
  ).filter((r) => r.rule === "no-unstable-hook-input");
  assert.deepEqual(
    reports.map(({ line, column }) => [line, column]),
    [[5, 34]],
  );
  assert.match(reports[0].message, /useRender.*element を毎回作る.*useEffect/);
});

test("custom hooks forward unstable references in the same component, unlike JSX props", () => {
  const reports = oxlint(
    {
      "forward.tsx": `import { useItems } from "./data";
export function useForward() { const items = useItems(); return items; }
export const useImplicit = () => useItems();
export const useWrapped = () => ({ items: useItems() });
export function useView() { const items = useItems(); return items && <Child items={items} />; }
export function Parent() { return useItems(); }`,
    },
    { contracts: { "./data#useItems": { returns: "unstable" } } },
  ).filter((r) => r.rule === "no-unstable-hook-input");
  assert.deepEqual(reports.map((r) => r.line).sort(), [2, 3, 4]);
  for (const report of reports) assert.match(report.message, /useItems.*呼び出し元/);
});

test("declaration and hook input checks have separate diagnostics and switches", () => {
  const files = {
    "split.tsx": `import { useState } from "react";
import { useItems, useStore } from "./data";
export function Parent() {
  const pair = useState(0);
  const items = useItems();
  const { items: records, id } = useStore();
  useTrack(items);
  useTrack(records);
  useTrack(id);
  return <Child pair={pair} items={items} records={records} />;
}`,
  };
  const config = {
    contracts: {
      "./data#useItems": { returns: "unstable" },
      "./data#useStore": {
        returns: "unstable",
        props: { items: { returns: "unstable" }, id: { returns: "stable" } },
      },
    },
  };
  const declaration = "require-hook-destructuring";
  const input = "no-unstable-hook-input";
  const relevant = (rules) =>
    oxlint(files, config, rules)
      .filter((r) => [declaration, input].includes(r.rule))
      .map((r) => [r.line, r.rule])
      .sort();
  assert.deepEqual(relevant(), [
    [4, declaration],
    [7, input],
    [8, input],
  ]);
  assert.deepEqual(relevant({ ["react-memo/" + input]: "off" }), [[4, declaration]]);
  assert.deepEqual(relevant({ ["react-memo/" + declaration]: "off" }), [
    [7, input],
    [8, input],
  ]);
});

test("hook inputs retain the identity of a value extracted from a local container", () => {
  const reports = oxlint(
    {
      "boxed.tsx": `import {useItems} from "./data";
export function Parent({id}) {
  const items = useItems();
  const data = {items, id};
  useTrack(data.items);
  useTrack(data.id);
  const alias = data;
  useTrack(alias["items"]);
  const nested = {inner: [data, id]};
  useTrack(nested.inner[0].items);
  useTrack(nested.inner[1]);
  const {items: list} = data;
  useTrack(list);
  useTrack(data.items.length);
  const twice = {first: items, second: items};
  useTrack(twice.second);
  useTrack(twice.first, twice.second);
  const {inner: [{items: selected}]} = nested;
  useTrack(selected);
  let current = data.items;
  useTrack(current);
  current = id;
  useTrack(current);
  useTrack(data?.items);
  useTrack(data?.id);
  return <Child items={data.items} />;
}`,
    },
    { contracts: { "./data#useItems": { returns: "unstable" } } },
  );
  assert.deepEqual(
    reports
      .filter((r) => r.rule === "no-unstable-hook-input")
      .map((r) => r.line)
      .sort((a, b) => a - b),
    [5, 8, 10, 13, 16, 17, 19, 21, 24],
  );
});

test("hook input checks apply to conditional components even with explicit compilation", () => {
  const reports = oxlint(
    {
      "view.tsx": `import {useItems} from "./data";
export const View = flag
  ? () => { "use memo"; useTrack(useItems()); return <p/>; }
  : () => { "use memo"; return <Child items={useItems()}/>; };`,
    },
    { contracts: { "./data#useItems": { returns: "unstable" } } },
  );
  assert.deepEqual(
    reports.filter((r) => r.rule === "no-unstable-hook-input").map((r) => r.line),
    [3],
  );
});
