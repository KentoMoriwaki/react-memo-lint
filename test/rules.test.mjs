import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";
import { RuleTester } from "oxlint/plugins-dev";
import * as ts from "typescript/sync";
import { classifyEvent, compileSource, unselectedTargets } from "../dist/compile.js";
import { programFor } from "../dist/types.js";
import { targetsIn } from "../dist/inventory.js";
import { perText } from "../dist/per-text.js";
import { rules } from "../dist/rules.js";
import { suppressesReact } from "../dist/suppression.js";
import { oxlint, withProject } from "./oxlint.mjs";
import { reactMemoLint } from "react-memo-lint";
import plugin from "react-memo-lint/oxlint";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;
const tester = new RuleTester();
const fixture = (code) => ({ code, filename: "fixture.tsx" });
const bad = (code, count = 1) => ({
  ...fixture(code),
  errors: Array.from({ length: count }, () => ({ messageId: "violation" })),
});
function check(name, valid, invalid) {
  tester.run(name, rules[name], { valid: valid.map(fixture), invalid });
}

test("the preset uses canonical rule names and leaves manual memo maintenance opt-in", () => {
  withProject({ "app.tsx": "export const x = 1;" }, {}, (root) => {
    const { rules: preset } = reactMemoLint({ root });
    for (const name of [
      "compile",
      "dropped-memo",
      "no-contract",
      "manual-memo",
      "unstable-hook-result",
      "no-unstable-hook-result",
      "flat-jsx-map",
    ]) {
      assert.ok(!Object.hasOwn(plugin.rules, name), name);
    }
    for (const name of [
      "memo-dependencies",
      "preserve-manual-memoization",
      "use-memo",
      "no-merged-primitive-memoization",
    ]) {
      assert.ok(Object.hasOwn(plugin.rules, name));
      assert.ok(!Object.hasOwn(preset, "react-memo/" + name));
    }
    for (const name of [
      "no-dropped-memoization",
      "require-hook-destructuring",
      "no-unstable-hook-input",
      "no-manual-memoization",
      "no-unstable-jsx-map-props",
      "require-compilation",
      "no-bailout",
      "exhaustive-deps",
    ]) {
      assert.equal(preset["react-memo/" + name], "error");
    }
    assert.equal(preset["react-memo/require-hook-contract"], "warn");
  });
});

test("manual memo advice is reported once at each call, including aliases", () => {
  const reports = oxlint({
    "alias.tsx": `import React, { useMemo as cache } from "react";
const { memo: wrap } = React;
const make = cache;
export function Example() {
  const map = make(() => new Map(), []);
  const n = cache(() => Math.max(1, 2), []);
  return <p>{n + map.size}</p>;
}
export const Wrapped = wrap(Example, same);
export const Other = React.memo(Example, same);
function local(cache) { return cache(() => new Set(), []); }`,
  })
    .filter((m) => m.rule === "no-manual-memoization")
    .sort((a, b) => a.line - b.line);
  assert.deepEqual(
    reports.map((r) => r.line),
    [5, 6, 9, 10],
  );
  assert.match(reports[0].message, /Map.*useState/);
  assert.doesNotMatch(reports[1].message, /useState/);
  for (const r of reports.slice(2)) assert.match(r.message, /比較関数/);
});

check(
  "no-manual-memoization",
  [
    "import {useState} from 'react'; const [x] = useState(1);",
    "import {memo} from './helper'; memo(x);",
    "import React from 'react'; function foo(React: any) { return React.memo(x); }",
    "const obj = {useMemo: 1}; console.log(obj.useMemo);",
  ],
  [
    bad("import {useMemo as cache} from 'react'; cache(() => 1, []);"),
    bad("import {useCallback} from 'react';"),
    bad("import * as R from 'react'; R.memo(Component);"),
    bad("import React from 'react'; React['useMemo'](() => 1, []);"),
    bad("import React from 'react'; const R = React; R.memo(Component);"),
    bad("import React from 'react'; const {useCallback: cb} = React;"),
    bad("export {memo as wrap} from 'react';"),
  ],
);

check(
  "no-compiler-opt-out",
  [
    "function Component() { return <div>use no memo</div>; }",
    "function Component() { const text = 'use no memo'; return <div>{text}</div>; }",
    "function Component() { return <div/>; }",
  ],
  [
    bad("function Component() { 'use no memo'; return <div/>; }"),
    bad("'use no memo'; export function Component() { return <div/>; }"),
    bad("function Component() { 'use no forget'; return <div/>; }"),
  ],
);

check(
  "no-effect-derived-dependencies",
  [
    "import {useEffect} from 'react'; function Comp({id}: Props){ useEffect(() => read(id), [id]); }",
    "import {useEffect, useState} from 'react'; function Comp(props: Props){ const [count] = useState(0); const {id} = props; const alias = count; useEffect(() => read(id, alias), [id, alias]); }",
    "import {useEffect} from 'react'; function Comp(){ const {data} = useQuery(); const item = data.item; useEffect(() => read(item.id), [item.id]); }",
    "import * as R from 'react'; function Comp(props: Props){ R.useLayoutEffect(() => read(props.id), [props.id]); }",
    "import {useEffect} from 'react'; function Comp(){ useEffect(() => connect(), []); }",
    "import {useEffect} from 'react'; function Comp(props: Props){ useEffect(() => read(props.current), [props.current]); }",
    "import React from 'react'; function Comp(props: Props){ const {useEffect: effect} = React; effect(() => read(props.id), [props.id]); }",
    "function notReact(){ const val = 42; useEffect(() => read(val), [val]); }",
  ],
  [
    bad(
      "import {useEffect} from 'react'; function Comp({id}: Props){ const options = create(id); useEffect(() => connect(options), [options]); }",
    ),
    bad(
      "import {useEffect as onEffect} from 'react'; function Comp(props: Props){ const key = JSON.stringify(props); onEffect(() => connect(key), [key]); }",
    ),
    bad(
      "import {useLayoutEffect} from 'react'; function Comp({id}: Props){ const key = id + 'suffix'; useLayoutEffect(() => connect(key), [key]); }",
    ),
    bad(
      "import {useEffect, useRef} from 'react'; function Comp(){ const ref = useRef(0); useEffect(() => read(ref.current), [ref.current]); }",
    ),
    bad(
      "import {useEffect} from 'react'; function Comp({id}: Props){ const deps = [id]; useEffect(() => read(id), deps); }",
    ),
    bad(
      "import {useEffect} from 'react'; function Comp(props: Props){ const {id, ...rest} = props; useEffect(() => read(rest), [rest]); }",
    ),
    bad(
      "import {useEffect} from 'react'; function Comp(props: Props){ const {id = compute()} = props; useEffect(() => read(id), [id]); }",
    ),
    bad(
      "import React from 'react'; function Comp(props: Props){ const {useEffect: effect} = React; const x = compute(props); effect(() => read(x), [x]); }",
    ),
    bad(
      "import {useEffect} from 'react'; function Comp({id}: Props){ useEffect(() => read(id + 1), [id + 1]); }",
    ),
    bad(
      "import {useEffect} from 'react'; function Comp({id}: Props){ const nested = {id}; const x = nested.id; useEffect(() => read(x), [x]); }",
    ),
  ],
);

check(
  "no-unstable-jsx-map-props",
  [
    "items.map(item => <Row key={item.id} item={item} onSelect={select}/>);",
    "items.map(item => <li key={item.id} onClick={() => select(item.id)}>{item.name.toUpperCase()}</li>);",
    "items.map(item => item.visible ? <Row item={item}/> : null);",
    "items.map(item => <Row item={active ? item : fallback} label={item.label ?? defaultLabel}/>);",
    "items.map(item => { const alias = item; return <Row item={alias}/>; });",
    "items.map(item => ({name: item.name}));",
    "items.map(item => <Row key={item.id} label={`row:${item.name}`} count={item.count + 1}/>);",
  ],
  [
    bad("items.map(item => <Row onSelect={() => select(item.id)}/>);"),
    bad("items.map(item => <Row options={{name: item.name}}/>);"),
    bad("items.map(item => <Row ids={[item.id]}/>);"),
    bad("items.map(item => { const {id, ...rest} = item; return <Row value={rest}/>; });"),
    bad("items.map(item => <Row value={new Map()}/>);"),
    bad(
      "items.map(item => { const options = {name: item.name}; return <Row options={options}/>; });",
    ),
    bad("items.map(item => <div><Icon/>{item.name}</div>);"),
    bad("items.map(item => <><Row item={item}/></>);"),
    bad("items.map(item => { return item.ok ? <div><span/></div> : null; });"),
    bad("items.map(item => <Row render={<div/>}/>);"),
    bad("items.map(item => { const element = <div><Icon/></div>; return element; });"),
    bad("function row(item: Item) { return <div><Icon/></div>; } items.map(row);"),
  ],
);

test("suppressions of React rules are found in both directive syntaxes", () => {
  for (const comment of [
    " eslint-disable ",
    " eslint-disable-next-line react-hooks/exhaustive-deps -- reason",
    " eslint react-hooks/exhaustive-deps: off ",
    " oxlint-disable ",
    "* oxlint-disable ",
    " oxlint-disable-next-line react-memo/no-lint-suppression",
  ])
    assert.ok(suppressesReact(comment), comment);
  assert.ok(!suppressesReact(" eslint-disable-next-line react-refresh/only-export-components"));
  assert.ok(!suppressesReact(" oxlint-disable no-console"));
});

test("bailouts and official diagnostics can be enabled independently", () => {
  const files = {
    "app.tsx": "export function App({obj}) { obj.x = 1; return <p>{obj.x}</p>; }",
    "helper.tsx": 'function lower(props) { "use memo"; props.x = 1; return <p>{props.x}</p>; }',
  };
  for (const disabled of [null, "immutability", "no-bailout"]) {
    const rules = disabled ? { ["react-memo/" + disabled]: "off" } : {};
    const reports = oxlint(files, {}, rules);
    for (const file of Object.keys(files)) {
      assert.deepEqual(
        reports
          .filter((m) => m.file === file)
          .map((m) => m.rule)
          .sort(),
        ["immutability", "no-bailout"].filter((rule) => rule !== disabled),
      );
    }
  }
});

test("lint and build agree on representative code", () => {
  const cases = [
    [
      "import {useState} from 'react'; export function Counter(){ const [n] = useState(0); return <p>{n}</p>; }",
      "success",
      null,
    ],
    [
      "export function Search(){ const f = () => { try { work(); } finally { finish(); } }; return <button onClick={f}/>; }",
      "failure",
      "todo",
    ],
    [
      "import {useCallback} from 'react'; export function Ref({resetKey}: {resetKey: string}) { const ref = useCallback((node: HTMLDivElement | null) => node?.scrollIntoView(), [resetKey]); return <div ref={ref}/>; }",
      "failure",
      "no-bailout",
    ],
    ["export function Search(){ 'use no memo'; return <div/>; }", "skip", "no-compiler-opt-out"],
    [
      "export function Search(){ const f = () => { try { work()?.x ?? 0; } catch { fallback(); } }; return <button onClick={f}/>; }",
      "success",
      null,
    ],
  ];
  const reports = oxlint(Object.fromEntries(cases.map(([code], i) => [`${i}.tsx`, code])));
  for (const [index, [code, expected, rule]] of cases.entries()) {
    const { events, code: compiled } = compileSource("fixture.tsx", code);
    assert.ok(events.map(classifyEvent).includes(expected), JSON.stringify(events));
    if (expected === "success") assert.match(compiled, /react\/compiler-runtime/);
    const reported = reports.filter((m) => m.file === `${index}.tsx`).map((m) => m.rule);
    if (rule) assert.ok(reported.includes(rule), reported.join());
    else assert.deepEqual(reported, []);
  }
});

test("coverage catches missing selection but not exported successful functions, explicit skips or ordinary functions", () => {
  const dir = mkdtempSync(join(tmpdir(), "react-memo-lint-"));
  const api = new ts.API();
  try {
    const f = join(dir, "fixture.tsx");
    const other = join(dir, "other.tsx");
    const code = `import {Missing as Alias} from './other';
export function Comp() { return <Alias/>; }
export function useValue(x: number) { return {x}; }
export const components = { div: function Mapped() { return <div/>; } };
export function Excluded() { 'use no memo'; return <div/>; }
export function ordinary(x: number) { return {x}; }
export class Boundary { render() { return <div/>; } }`;
    const otherCode = "export function Missing() { return null; }";
    writeFileSync(f, code);
    writeFileSync(other, otherCode);
    const program = api.createProgram([f, other], {
      jsx: ts.JsxEmit.Preserve,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      module: ts.ModuleKind.ESNext,
      noLib: true,
      types: [],
    });
    const targets = targetsIn(program, f);
    assert.deepEqual(
      targets.map((target) => target.name).sort((a, b) => a.localeCompare(b)),
      ["Comp", "Excluded", "Mapped", "Missing", "useValue"],
    );
    const results = new Map([
      [f, compileSource(f, code).events],
      [other, compileSource(other, otherCode).events],
    ]);
    assert.deepEqual(
      unselectedTargets(targets, results)
        .map((target) => target.name)
        .sort((a, b) => a.localeCompare(b)),
      ["Mapped", "Missing", "useValue"],
    );
  } finally {
    api.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("native snapshots reuse unchanged text and keep unsaved edits when a file is added", () => {
  withProject({ "data.ts": "export const value = 0;" }, {}, (root) => {
    const data = join(root, "src/data.ts");
    const view = join(root, "src/view.tsx");
    const text = "export const value = 'edited';";
    const first = programFor(data, text);
    assert.equal(programFor(data, text), first);
    const code = 'import { value } from "./data"; export const copy = value;';
    const added = programFor(view, code);
    assert.equal(added.id, first.id);
    assert.equal(added.getSourceFile(data).text, text);
    function copyType() {
      const program = programFor(view, code);
      const value =
        program.getSourceFile(view).statements[1].declarationList.declarations[0].initializer;
      return program.getProject().checker.getTypeAtLocation(value).flags;
    }
    assert.ok(copyType() & ts.TypeFlags.StringLike);
    const updated = programFor(data, "export const value = 42;");
    assert.equal(updated.id, first.id);
    assert.equal(updated.getSourceFile(view).text, code);
    assert.ok(copyType() & ts.TypeFlags.NumberLike);
  });
});

test("typed dependencies distinguish refs from ordinary props with a current property", () => {
  const reports = oxlint({
    "view.tsx": `import { useEffect } from "react";
interface RefObject<T> { current: T }
export function View({ref, plain}: {ref: RefObject<number>, plain: {current: number}}) {
  useEffect(() => {}, [plain.current,
    ref.current]);
  return null;
}`,
  });
  assert.deepEqual(
    reports.filter((r) => r.rule === "no-effect-derived-dependencies").map((r) => r.line),
    [5],
  );
});

test("typed JSX map distinguishes primitive-returning calls, new references, and existing ones", () => {
  const code = `type Item = { id: string };
declare const items: Item[];
declare const map: ReadonlyMap<string, Item>;
declare function primitive(item: Item): string;
declare function fresh(item: Item): Item;
declare const fallback: Item;
declare const active: boolean;
items.map(item => <Row value={primitive(item)} />);
items.map(item => <Row value={fresh(item)} />);
items.map(item => <Row value={map.get(item.id) ?? fallback} />);
items.map(item => <Row value={active ? item : fallback} />);
items.map(item => { const selected = map.get(item.id); return <Row value={selected} />; });`;
  assert.deepEqual(
    oxlint({ "fixture.tsx": code }).map((message) => [message.rule, message.line]),
    [["no-unstable-jsx-map-props", 9]],
  );
});

test("compiler event classification fails closed on new events", () => {
  for (const kind of ["CompileError", "PipelineError", "TransformError"])
    assert.equal(classifyEvent({ kind }), "failure");
  assert.throws(() => classifyEvent({ kind: "NewUnknownEvent" }), /Unrecognized/);
});

test("rules share one result per text and follow unsaved changes", () => {
  let runs = 0;
  const lengthOf = perText((filename, text) => {
    runs++;
    return text.length;
  });
  const context = (text) => ({ filename: "a.tsx", sourceCode: { text } });
  assert.equal(lengthOf(context("one")), 3);
  assert.equal(lengthOf(context("one")), 3);
  assert.equal(runs, 1);
  assert.equal(lengthOf(context("three")), 5);
  assert.equal(runs, 2);
});

test("primitive advice requires matching types and a verified cache split", () => {
  const name = "no-merged-primitive-memoization";
  const app = (init, arg = "key", other = "b", extra = "") => `
    import { fmt, check, count, calc, maybe, mixed, literal, unsafe, object, useKey } from "./lib";
    export function Panel({a,b}: {a:string; b:string}) {
      ${extra}
      const key = ${init};
      const x = calc(${arg}, ${other});
      return <div>{x}</div>;
    }`;
  const files = {
    "lib.ts": `
      export declare function fmt(a: string): string;
      export declare function check(a: string): boolean;
      export declare function count(a: string): number;
      export declare function calc(a: unknown,b: unknown): string;
      export declare function maybe(a: string): string | undefined;
      export declare function mixed(a: string): string | boolean;
      export declare function literal(a: string): "a" | "b";
      export declare function unsafe(a: string): any;
      export declare function object(a: string): object;
      export declare function useKey(a: string): string;`,
    "string.tsx": app("fmt(a)", "key", "b", "/* 🐈 */"),
    "boolean.tsx": app("check(a)"),
    "number.tsx": app("count(a)"),
    "hook.ts": `import {fmt,calc} from "./lib";
      export function useData(a: string,b: string){
        "use memo";
        const key=fmt(a);
        return calc(key,b);
      }`,
    "nullable.tsx": app("maybe(a)"),
    "mixed.tsx": app("mixed(a)"),
    "literal.tsx": app("literal(a)"),
    "any.tsx": app("unsafe(a)"),
    "assertion.tsx": app("unsafe(a) as string"),
    "object.tsx": app("object(a)"),
    "shadow.tsx": app("fmt(a)", "key", "b", "const String = fmt;"),
    "unchanged.tsx": app("fmt(a)", "key", "a"),
    "stillShared.tsx": app("fmt(a)", "key", "[key,b]"),
    "together.tsx": app("fmt(a)", "key", "flag", "const flag = check(b);"),
    "unknown.tsx": app("unresolved(a)"),
    "unsafeAnnotation.tsx": app("unsafe(a)").replace("const key =", "const key: string ="),
    "converted.tsx": app("String(fmt(a))"),
    "hookResult.tsx": app("useKey(a)"),
    "optout.tsx": app("fmt(a)", "key", "b", '"use no memo";'),
  };
  const reports = oxlint(files, {}, { ["react-memo/" + name]: "warn" })
    .filter((r) => r.rule === name)
    .sort((a, b) => a.file.localeCompare(b.file));
  assert.deepEqual(
    reports.map((r) => [r.file, r.severity, r.line]),
    [
      ["boolean.tsx", "warning", 6],
      ["hook.ts", "warning", 5],
      ["number.tsx", "warning", 6],
      ["string.tsx", "warning", 6],
      ["together.tsx", "warning", 6],
    ],
  );
  for (const [i, wrap] of ["Boolean", "String", "Number", "String"].entries()) {
    assert.ok(reports[i].message.includes(wrap + "(key)"));
    assert.match(reports[i].message, /\[a, b\].*key. は \[a\]/);
  }
  assert.match(reports[4].message, /String\(key\).*Boolean\(flag\).*key. は \[a\].*flag. は \[b\]/);
});
