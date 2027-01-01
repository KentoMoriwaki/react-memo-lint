import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { reactCompiler } from "react-memo-lint/vite";
import { reactMemoLint } from "react-memo-lint";
import { analyzeSource } from "react-memo-lint/analysis";
import { transformSync } from "../compiler/index.js";
import { compileModule, compileSource } from "../dist/compile.js";
import { plan } from "../dist/selective/plan.js";
import { oxlint, runOxlint, withProject } from "./oxlint.mjs";

const config = { manualMemoization: "selective" };
const forbid = { manualMemoization: "forbid" };
const file = "example.tsx";
const fixFirst = /^手で直す前に `npx oxlint --fix`.*`npx oxlint`.*残った報告だけ/;
const proposal = (source) => plan(file, source, config);
const analysis = (source) => analyzeSource(file, source).functions[0];
const deps = (source, name) => analysis(source).computations.find((r) => r.name === name)?.deps;
const lib = 'import {make, calc, read} from "./lib";\n';
const panel = (declaration, initial = "0") =>
  lib +
  `import {useState} from "react";
export function Panel({a}) {
  ${declaration}
  const [b] = useState(${initial});
  const result = calc(key, b);
  return <div>{result}</div>;
}`;

test("selective is the schema and preset default, with the same Compiler gates in forbid", () => {
  const schema = JSON.parse(
    readFileSync(new URL("../react-memo.schema.json", import.meta.url), "utf8"),
  );
  assert.equal(schema.properties.manualMemoization.default, "selective");
  for (const mode of [undefined, "forbid", "selective"]) {
    withProject({ [file]: lib }, { manualMemoization: mode }, (root) => {
      const { rules } = reactMemoLint({ root });
      for (const name of [
        "no-bailout",
        "no-effect-derived-dependencies",
        "no-dropped-memoization",
        "require-compilation",
        "exhaustive-deps",
        "no-compiler-opt-out",
      ])
        assert.equal(rules["react-memo/" + name], "error");
      for (const name of [
        "no-redundant-memoization",
        "memo-dependencies",
        "preserve-manual-memoization",
        "use-memo",
      ])
        assert.equal(rules["react-memo/" + name], mode !== "forbid" ? "error" : undefined);
      assert.equal(rules["react-memo/no-wide-memo-scope"], undefined);
    });
  }
  withProject({ [file]: lib }, { manualMemoization: "other" }, (root) =>
    assert.throws(() => reactMemoLint({ root }), /manualMemoization/),
  );
});

test("both presets accept a computation-only hook with an explicit compiler directive", () => {
  const source = `export function useVisible(items: string[]) {
  "use memo";
  return items.filter(Boolean);
}`;
  assert.deepEqual(deps(source, "return"), ["items"]);
  for (const preset of [config, forbid]) {
    assert.deepEqual(oxlint({ [file]: source }, preset), []);
    const reports = oxlint({ [file]: source.replace('"use memo";', "") }, preset);
    assert.deepEqual(
      reports.map(({ rule, severity }) => [rule, severity]),
      [["require-compilation", "error"]],
    );
  }
});

const authored = (source) =>
  source.replace("make(a)", "useLookupKey(a)") +
  '\nfunction useLookupKey(input:string) { "use memo"; return make(input); }';

test("forbid reports the narrow target without applying a wider move or writing a hook", () => {
  const files = {
    "move.tsx": panel("const key = make(a);"),
    "input.tsx": panel("const key = make(a);", "read(key)"),
  };
  const ordered = (reports) => reports.sort((a, b) => a.file.localeCompare(b.file));
  const defaults = ordered(oxlint(files));
  assert.deepEqual(defaults, ordered(oxlint(files, config)));
  assert.equal(defaults.length, 2);
  for (const report of defaults) {
    assert.match(report.message, /useMemo.*\[a\]/);
    assert.doesNotMatch(report.message, /String\(\)/);
  }
  withProject(files, forbid, (root) => {
    const reports = ordered(runOxlint(root).diagnostics);
    assert.deepEqual(
      reports.map(({ message, ...rest }) => rest),
      defaults.map(({ message, ...rest }) => rest),
    );
    for (const { message } of reports) {
      assert.match(message, /`key`.*比較条件は \[a\].*"use memo".*custom hook/);
      assert.match(message, /意味のまとまり.*テスト/);
      assert.doesNotMatch(message, /--fix|useMemo|useCallback|usePanelKey/);
    }
    assert.match(
      reports.find((r) => r.file === "move.tsx").message,
      /移す案.*\[a, b\].*移動しません/,
    );
    for (let pass = 0; pass < 2; pass++) {
      runOxlint(root, {}, true);
      for (const [name, source] of Object.entries(files))
        assert.equal(readFileSync(join(root, "src", name), "utf8"), source);
      assert.deepEqual(ordered(runOxlint(root).diagnostics), reports);
    }
  });
  const fixed = Object.fromEntries(
    Object.entries(files).map(([name, source]) => [name, authored(source)]),
  );
  assert.deepEqual(oxlint(fixed, forbid), []);
  for (const source of Object.values(fixed)) {
    const [panel, hook] = analyzeSource(file, source).functions;
    assert.deepEqual(panel.dropped, []);
    assert.deepEqual(hook.dropped, []);
    assert.deepEqual(hook.computations.find((c) => c.name === "return").deps, ["input"]);
    assert.deepEqual(deps(source, "result"), ["b", "key"]);
  }
});

test("a hand-written hook and the selective fix skip the same work when only state or only the raw input changes", () => {
  const source = panel("const key = make(a);").replace("Panel({a})", "Panel({a}: {a:string})");
  for (const mode of [config, forbid]) {
    const fixed = mode === forbid ? authored(source) : proposal(source).source;
    const { code } = compileSource(file, fixed);
    const js = transformSync("panel.jsx", code, { jsx: { runtime: "classic", pragma: "h" } });
    assert.deepEqual(js.errors, []);
    // Simulate one mounted instance with one cache per _c call, including
    // the call inside a custom hook. Execute only this fixed test fixture.
    const load = new Function(
      "_c",
      "h",
      "useState",
      "make",
      "calc",
      js.code.replace(/^import .*$/gm, "").replace("export function Panel", "function Panel") +
        "\nreturn Panel;",
    );
    const caches = [];
    let slot, state;
    const calls = [];
    const render = load(
      (size) => (caches[slot++] ??= Array(size).fill(Symbol.for("react.memo_cache_sentinel"))),
      (_, props, child) => child,
      () => [state],
      (a) => {
        calls.push("make");
        return a.trim();
      },
      (key, b) => {
        calls.push("calc");
        return key + b;
      },
    );
    for (const [a, b] of [
      ["x", 1],
      ["x", 2],
      ["x", 2],
      [" x", 2],
      ["y", 2],
    ]) {
      state = b;
      slot = 0;
      assert.equal(render({ a }), a.trim() + b);
    }
    assert.deepEqual(calls, ["make", "calc", "calc", "make", "make", "calc"]);
  }
});

test("rank an actual split guard ahead of a move and check the primitive alternative", () => {
  const moved = panel("").replace("const result", "const key = make(a); const result");
  assert.deepEqual(analysis(moved).dropped, []);
  assert.deepEqual(deps(moved, "key"), ["a", "b"]);
  for (const initial of ["0", "read(key)"]) {
    const source = panel("const key = make(a);", initial);
    const edit = proposal(source);
    assert.equal(edit.kind, "restore");
    assert.match(edit.message, /useMemo.*\[a\]/);
    assert.deepEqual(deps(edit.source, "key"), ["a"]);
    assert.deepEqual(deps(edit.source, "result"), ["b", "key"]);
    for (const conversion of ["String", "Number", "Boolean"]) {
      const primitive = panel(`const key = ${conversion}(make(a));`, initial);
      assert.deepEqual(analysis(primitive).dropped, []);
      assert.deepEqual(deps(primitive, "result"), deps(edit.source, "result"));
    }
    assert.equal(proposal(edit.source), undefined);
  }
});

test("move on equal conditions, preserving comments, hook order and CRLF", () => {
  const source =
    lib +
    `import {useState} from "react";
export function useValue(a) {
  // keep with key
  const key = make(a)
  const [b] = useState(0)
  read(key)
  return key
}`.replaceAll("\n", "\r\n");
  const edit = proposal(source);
  assert.equal(plan(file, source, forbid).source, edit.source);
  assert.match(edit.source, /useState\(0\);\r\n  \/\/ keep with key\r\n  const key/);
  assert.doesNotMatch(edit.source, /useMemo/);
  assert.deepEqual(deps(edit.source, "key"), ["a"]);
  assert.equal(proposal(edit.source), undefined);
});

test("a callback crossing hooks gets useCallback and keeps its original body", () => {
  const source = `import {useRef,useState} from "react";
import {act, notify, compute, Box, useMenu, useFlag} from "./lib";
export function Row({item}) {
  const ref = useRef(null);
  const [,setOpen] = useState(false);
  const rename = () => setOpen(true);
  const select = (i:number) => {ref.current=true; act(notify(item.id,i))};
  const menu = useMenu({open:()=>setOpen(true),rename,select});
  const flag = useFlag(item.id);
  const options = compute(item,{select,pin:{checked:flag,toggle:()=>act(!flag)}});
  return <Box options={options} menu={menu} />;
}`;
  const edit = proposal(source);
  assert.match(
    edit.source,
    /useCallback\(\(i:number\) => \{ref.current=true; act\(notify\(item.id,i\)\)\}, \[ref, item\]\)/,
  );
  assert.deepEqual(analysis(edit.source).dropped, []);
  assert.equal(proposal(edit.source), undefined);

  assert.equal(plan(file, source, forbid), undefined);
  const [drop] = oxlint({ [file]: source }, forbid).filter(
    (d) => d.rule === "no-dropped-memoization",
  );
  assert.match(drop.message, /select.*\[item.id\].*custom hook/);
  assert.doesNotMatch(drop.message, /useCallback|useRowSelect/);
});

test("recheck interacting removals and compare generated JS, not just reported deps", async () => {
  const source =
    lib +
    `import {useMemo} from "react";
export function View({a}) {
  const y = useMemo(()=>make(a),[a]);
  const z = useMemo(()=>calc(y),[y]);
  return <p>{z}</p>
}`;
  const edit = proposal(source);
  assert.equal(edit.kind, "remove");
  assert.match(edit.source, /const y = useMemo/);
  assert.match(edit.source, /const z = calc\(y\)/);
  assert.equal(
    (await compileModule(file, source)).code,
    (await compileModule(file, edit.source)).code,
  );
  assert.equal(proposal(edit.source), undefined);
  const original =
    lib +
    'import {useMemo} from "react";export function View({a}){const y=useMemo(()=>make(a),[a]);return <p>{y(a)}</p>}';
  const unwrapped = original.replace("useMemo(()=>make(a),[a])", "make(a)");
  assert.deepEqual(deps(original, "y"), deps(unwrapped, "y"));
  assert.notEqual(compileSource(file, original).code, compileSource(file, unwrapped).code);
  assert.equal(proposal(original), undefined);
});

test("guard against comment loss, shadowing, impure calls and conditional hooks", () => {
  const sources = [
    lib +
      'import {useMemo} from "react";export function View({a}){const y=useMemo(/* keep */()=>make(a),[a]);return <p>{y}</p>}',
    lib +
      'import {useMemo as cache} from "react";export function View({a,cache}){const y=cache(()=>make(a),[a]);return <p>{y}</p>}',
    panel("const key = Date.now();"),
    panel("const key = make(a);", "read(key)").replace("Panel({a})", "Panel({a,useMemo})"),
    panel("if(!a)return null; const key=make(a);", "read(key)"),
  ];
  for (const source of sources) assert.equal(proposal(source), undefined, source);
});

test("one default Oxlint fix handles additions and removals, then reaches a fixed point", () => {
  const source =
    panel("const key = make(a);").replace("{useState}", "{useMemo, useState}") +
    `
export function Other({a}) {
  const value = useMemo<Result>(()=>make(a),[a]);
  return <p>{value}</p>
}`;
  const redundant =
    lib +
    'import {useCallback} from "react";export function View({a}){const y=useCallback(()=>{ make(a) },[a]);return <p>{y()}</p>}';
  withProject({ [file]: source, "other.tsx": redundant }, {}, (root) => {
    const read = () =>
      [file, "other.tsx"].map((name) => readFileSync(join(root, "src", name), "utf8"));
    const before = runOxlint(root).diagnostics;
    assert.deepEqual(before.map((d) => d.rule).sort(), [
      "no-dropped-memoization",
      "no-redundant-memoization",
    ]);
    for (const { message } of before) {
      assert.match(message, fixFirst);
      assert.match(message, /このファイルの自動修正内容/);
      assert.doesNotMatch(message, /包んでください|外してください|自動修正案がない場合/);
    }
    const drop = before.find((d) => d.file === file);
    assert.match(drop.message, /先に宣言を移すと.*条件が広いまま報告が消える/);
    assert.match(drop.message, /useMemo.*\[a\]/);
    assert.doesNotMatch(drop.message, /String\(\)/);
    runOxlint(root, {}, true);
    const fixed = read();
    assert.match(fixed[0], /key = useMemo/);
    assert.match(fixed[0], /value: Result = make\(a\)/);
    assert.doesNotMatch(fixed[1], /useCallback/);
    assert.deepEqual(runOxlint(root).diagnostics, []);
    runOxlint(root, {}, true);
    assert.deepEqual(read(), fixed);
  });
});

test("run --fix before manual advice, leaving wider existing caches alone", () => {
  const mixed =
    panel("const key = Date.now();") +
    `
export function Other({a}) {
  const key = make(a);
  const [b] = useState(0);
  const result = calc(key, b);
  return <div>{result}</div>;
}`;
  const moved = panel("").replace("const result", "const key = make(a); const result");
  withProject({ [file]: mixed, "wide.tsx": moved }, {}, (root) => {
    const before = runOxlint(root).diagnostics.filter((d) => d.rule === "no-dropped-memoization");
    assert.equal(before.length, 2);
    for (const { message } of before) {
      assert.match(message, fixFirst);
      assert.doesNotMatch(message, /先に L4 の purity/);
    }
    assert.equal(before.filter((d) => d.message.includes("このファイルの自動修正内容")).length, 1);
    runOxlint(root, {}, true);
    const after = runOxlint(root).diagnostics;
    assert.ok(after.every((d) => d.file === file));
    const remaining = after.filter((d) => d.rule === "no-dropped-memoization");
    assert.equal(remaining.length, 1);
    assert.match(remaining[0].message, /先に L4 の purity/);
    assert.doesNotMatch(remaining[0].message, /--fix/);
    assert.equal(readFileSync(join(root, "src", "wide.tsx"), "utf8"), moved);
    assert.deepEqual(deps(moved, "key"), ["a", "b"]);
    assert.match(readFileSync(join(root, "src", file), "utf8"), /key = useMemo.*\[a\]/);
  });
});

test("delegate memo dependencies only; keep effect errors, React.memo and bailout checks", () => {
  const diagnostics = oxlint(
    {
      "effects.tsx":
        lib +
        `import React, {useEffect as observe,useInsertionEffect,useMemo} from "react";
    export function View({a,b}) {
      const item = {a};
      const result = useMemo(()=>make(item),[item]);
      observe(()=>read(b),[]);
      useInsertionEffect(()=>read(b),[]);
      React.useLayoutEffect(()=>read(b),[]);
      return <p>{result}</p>
    }
    export const Wrapper = React.memo(View);`,
      "missing.tsx":
        lib +
        'import {useCallback} from "react";export function View({a}){const run=useCallback(()=>make(a),[]);return <button onClick={run}/>}',
      "wide.tsx": panel("const key = make(a);").replace(
        "const [b] = useState(0);",
        "const b = read(a);",
      ),
    },
    config,
  );
  const effects = diagnostics.filter((d) => d.rule === "exhaustive-deps");
  assert.equal(effects.length, 3);
  assert.ok(effects.every((d) => d.message.includes("'b'")));
  assert.equal(diagnostics.filter((d) => d.rule === "no-manual-memoization").length, 1);
  for (const rule of ["memo-dependencies", "no-bailout"])
    assert.ok(diagnostics.some((d) => d.rule === rule && d.file === "missing.tsx"));
  assert.deepEqual(
    diagnostics.filter((d) => d.file === "wide.tsx"),
    [],
  );
});

test("a chain of derived lists does not depend on unrelated state after repair", () => {
  const source = `import {useState} from "react";
import {Cell,Box} from "./lib";
export function List({rows,category,q}){
  const items=rows.filter(r=>r.category===category);
  const visible=items.filter(r=>r.name.includes(q));
  const ids=visible.map(r=>r.id);
  const [draft]=useState("");
  return <Box ids={ids} draft={draft}>{visible.map(row=><Cell row={row}/>)}</Box>;
}`;
  const edit = proposal(source);
  assert.match(edit.message, /visible.*useMemo.*\[items, q\]/);
  assert.deepEqual(deps(edit.source, "items"), ["category", "rows"]);
  assert.deepEqual(deps(edit.source, "visible"), ["items", "q"]);
  assert.deepEqual(deps(edit.source, "ids"), ["visible"]);
  assert.equal(proposal(edit.source), undefined);

  assert.equal(plan(file, source, forbid), undefined);
  const reports = oxlint({ [file]: source }, forbid);
  assert.ok(reports.some((r) => /visible.*\[items, q\].*custom hook/.test(r.message)));
});

test("a dropped scope without a verified fix still fails lint", () => {
  const source = panel("const key = Date.now();");
  const reports = oxlint({ [file]: source }, config);
  assert.deepEqual(oxlint({ [file]: source }, forbid), reports);
  const dropped = reports.find((d) => d.rule === "no-dropped-memoization");
  assert.equal(dropped.severity, "error");
  assert.match(dropped.message, /先に L4 の purity/);
  assert.match(dropped.message, /selective-memo.md/);
  assert.doesNotMatch(dropped.message, /String\(\)|生成コードの比較条件/);
});

test("independent repairs are reconsidered until stable without a diagnostic limit", () => {
  const source =
    lib +
    `import {useMemo,useState} from "react";
    export function Grid({rows}) {
      const first=rows.map(x=>x.first);
      const last=rows.map(x=>x.last);
      const [sort]=useState(0);
      return <div>{calc(first, last, sort)}</div>;
    }`;
  const edit = proposal(source);
  assert.equal(analysis(source).dropped.length, 2);
  assert.deepEqual(analysis(edit.source).dropped, []);
  assert.equal(proposal(edit.source), undefined);
});

test("Vite still rejects the drop and emits exactly the verified Compiler output after repair", async () => {
  const source = panel("const key = make(a);");
  for (const mode of [config, forbid])
    await withProject({ [file]: source }, mode, async (root) => {
      const [plugin] = reactCompiler({ root });
      const path = join(root, "src", file);
      const transform = (text) => plugin.transform.handler.call({ environment: {} }, text, path);
      await assert.rejects(transform(source), /no-dropped-memoization.*npx oxlint --fix/);
      const fixed = mode === forbid ? authored(source) : proposal(source).source;
      const result = await transform(fixed);
      assert.equal(result.code, compileSource(path, fixed).code);
    });
});

test("a completed loop permits a hook, a return from the enclosing function does not", () => {
  const loop = "const cells=[]; for (const item of a) cells.push(item); const key=make(cells);";
  const fixed = proposal(panel(loop));
  assert.match(fixed.source, /useMemo\(.*make\(cells\).*\[cells\]/);
  assert.equal(proposal(fixed.source), undefined);
  assert.equal(
    proposal(panel(loop.replace("cells.push(item)", "if(item) return null"), "read(key)")),
    undefined,
  );
});

test("split an unconditional hook from a fallback, preserving evaluation order", () => {
  const body = (expr) => `import {useData} from "./lib";export function useRows(){${expr}}`;
  for (const expr of [
    "return useData() ?? []",
    "const rows=useData()?.map(x=>x.id) ?? [];return rows",
  ]) {
    const source = body(expr);
    assert.equal(analysis(source).dropped.length, 1);
    const edit = proposal(source);
    assert.equal(plan(file, source, forbid).source, edit.source);
    assert.match(edit.source, /const dataResult = useData\(\);/);
    assert.doesNotMatch(edit.source, /useMemo/);
    assert.deepEqual(analysis(edit.source).dropped, []);
    assert.equal(proposal(edit.source), undefined);
  }
  for (const expr of [
    "const dataResult=0;return useData() ?? []",
    "return enabled && useData() || []",
    "return read().wrap(useData()) ?? []",
  ])
    assert.equal(proposal(body(expr)), undefined);
});

test("both presets allow primitive results and still require every input", () => {
  const source =
    lib +
    `import {useEffect, useLayoutEffect, useInsertionEffect as observe} from "react";
export function Panel({id, total}) {
  const options = {id};
  const label = "row-" + id;
  const count = total + 1;
  const visible = count > 1;
  useEffect(() => read(options, visible), [options, visible]);
  useLayoutEffect(() => read(label), [label]);
  observe(() => read(count), [count]);
  return <p>{label}</p>;
}`;
  for (const preset of [config, forbid]) {
    assert.deepEqual(
      oxlint({ [file]: source }, preset).map((r) => r.rule),
      ["no-effect-derived-dependencies"],
    );
    const missing = source.replace("[options, visible]", "[visible]");
    const reports = oxlint({ [file]: missing }, preset);
    assert.deepEqual(
      reports.map((r) => r.rule),
      ["exhaustive-deps"],
    );
    assert.match(reports[0].message, /'options'/);
  }
});

test("both presets check Effect inputs independently of wide or dropped caches", () => {
  const source =
    lib +
    `import {useEffect} from "react";
export function View({a,b}) {
  const value = make(a);
  const result = calc(value,b);
  useEffect(() => read(value), [value]);
  return <p>{result}</p>;
}`;
  assert.deepEqual(deps(source, "value"), ["a", "b"]);
  const dropped = source
    .replace("{useEffect}", "{useEffect, useState}")
    .replace("View({a,b})", "View({a})")
    .replace("const result", "const [b] = useState(0); const result");
  for (const preset of [config, forbid]) {
    assert.deepEqual(
      oxlint({ [file]: source }, preset).map((r) => r.rule),
      ["no-effect-derived-dependencies"],
    );
    assert.deepEqual(
      oxlint({ [file]: dropped }, preset)
        .map((r) => r.rule)
        .sort(),
      ["no-dropped-memoization", "no-effect-derived-dependencies"],
    );
  }
});

test("do not remove the Effect boundary even for identical generated JS", () => {
  const source =
    lib +
    `import React from "react";
export function View({a}) {
  const options = React.useMemo(() => ({a}), [a]);
  React.useEffect(() => read(options), [options]);
  return <p>{options.a}</p>;
}`;
  const expected = source.replace("React.useMemo(() => ({a}), [a])", "{a}");
  assert.equal(compileSource(file, source).code, compileSource(file, expected).code);
  for (const preset of [config, forbid]) {
    withProject({ [file]: source }, preset, (root) => {
      runOxlint(root, {}, true);
      assert.equal(readFileSync(join(root, "src", file), "utf8"), source);
      assert.deepEqual(
        runOxlint(root).diagnostics.map((d) => d.rule),
        preset === forbid ? ["no-manual-memoization"] : [],
      );
    });
  }
});

test("keep a memo when removing it changes generated JS for an aliased Effect", () => {
  for (const alias of ["const observe = React.useEffect;", "const {useEffect: observe} = React;"]) {
    const source =
      lib +
      `import React from "react";${alias}
      export function View({a}){const y=React.useMemo(()=>make(a),[a]);observe(()=>read(y.x),[y.x]);return <p>{y}</p>}`;
    const unwrapped = source.replace("React.useMemo(()=>make(a),[a])", "make(a)");
    assert.notEqual(compileSource(file, source).code, compileSource(file, unwrapped).code);
    assert.equal(proposal(source), undefined);
  }
});

test("both modes report the same aliased Effect error without fixing dependencies", () => {
  const source =
    lib +
    'import {useEffect as observe} from "react";export function View({a}){observe(()=>read(a),[]);return <p/>}';
  assert.deepEqual(oxlint({ [file]: source }, forbid), oxlint({ [file]: source }, config));
  withProject({ [file]: source }, {}, (root) => {
    runOxlint(root, {}, true);
    assert.equal(readFileSync(join(root, "src", file), "utf8"), source);
    const diagnostics = runOxlint(root).diagnostics;
    assert.deepEqual(
      diagnostics.map((d) => d.rule),
      ["exhaustive-deps"],
    );
    assert.match(diagnostics[0].message, /'a'/);
  });
});

test("the documented onError example fixes both reports by removing the forward reference", () => {
  const guide = readFileSync(new URL("../docs/selective-memo.md", import.meta.url), "utf8");
  const section = guide.split('id="callback-before-declaration"')[1];
  const imports =
    'import {useAction, useLoaded, usePending, isNetworkError, load, save, describe} from "./lib";';
  const [before, after] = [...section.matchAll(/```tsx\n([\s\S]*?)```/g)].map(
    ([, body]) => `${imports}\nexport function Panel() {\n${body}}`,
  );
  const variants = (source) => ({
    "input.tsx": source,
    "across.tsx": source.replace("usePending(list.data)", "usePending()"),
  });
  for (const mode of [forbid, {}]) {
    const reports = oxlint(variants(before), mode);
    for (const name of ["input.tsx", "across.tsx"]) {
      const pair = reports.filter((r) => r.file === name).sort((a, b) => a.line - b.line);
      assert.equal(pair.length, 2);
      const [reference, crossing] = pair;
      for (const report of pair) {
        assert.equal(report.rule, "no-dropped-memoization");
        assert.match(report.message, /宣言前の参照（L4 の `list`）を先に直し、再検査/);
        assert.doesNotMatch(report.message, /hook の戻り値ではない|frozen ではありません/);
      }
      assert.match(reference.message, /hook の戻り値 `list`[^]*onError.*宣言後の関数/);
      assert.match(crossing.message, /書き換えられる可能性/);
      assert.doesNotMatch(crossing.message, /String\(\)|計算を専用の hook|子コンポーネント/);
    }
    assert.deepEqual(oxlint(variants(after), mode), []);
  }
  assert.doesNotMatch(after, /useRef|useLayoutEffect/);
  assert.equal(proposal(after), undefined);
});

test("a separate dropped scope on the same line keeps its own advice", () => {
  const source = `import {useAction,useLoaded,usePending,describe,useOther} from "./lib";
    export function Panel({a}) {
      const {run}=useAction({onError:e=>list.setError(e)});
      const list=useLoaded();
      usePending(list.data);
      const label=describe(list.error);
      const key=describe(a);
      const b=useOther();
      return <p onClick={run}>{label}{describe(key,b)}</p>;
    }`.replaceAll("\n", " ");
  const reports = analysis(source).dropped;
  assert.equal(reports.length, 3);
  assert.equal(reports.filter((r) => r.message.includes("宣言前の参照")).length, 2);
  const unrelated = reports.find((r) => r.message.includes("`key`（L1）が hook"));
  assert.match(unrelated.message, fixFirst);
  assert.doesNotMatch(unrelated.message, /宣言前の参照/);
  assert.match(unrelated.message, /selective-memo\.md/);
});

test("forbid removes redundant memos and keeps both design decisions pending across passes", () => {
  const source =
    panel("const key = make(a);", "read(key)")
      .replace("Panel({a})", "Panel({a}: {a: string})")
      .replace("{useState}", "{useMemo, useState}") +
    `

export function Another({a}: {a: number}) {
  const key = make(a);
  const [b] = useState(0);
  const result = calc(key,b);
  return <div>{result}</div>;
}
export function Last({a}: {a: number}) {
  const y = useMemo(()=>make(a), [a]);
  return <div>{y}</div>;
}`;
  const redundant =
    lib +
    'import {useMemo as useCache} from "react";export function View({a}){const y=useCache(()=>make(a),[a]);return <p>{y}</p>}';
  const remaining = panel("const key = useMemo(()=>make(a), [a]);").replace(
    "{useState}",
    "{useMemo, useState}",
  );
  withProject(
    { [file]: source.replaceAll("\n", "\r\n"), "remove.tsx": redundant, "keep.tsx": remaining },
    forbid,
    (root) => {
      const read = (name) => readFileSync(join(root, "src", name), "utf8");
      const reports = runOxlint(root).diagnostics;
      assert.equal(
        reports.filter((d) => d.file === file && d.message.includes("このファイルの自動修正内容"))
          .length,
        1,
      );
      const removal = reports.filter((d) => d.file === "remove.tsx");
      assert.deepEqual(
        removal.map((d) => d.rule),
        ["no-manual-memoization"],
      );
      assert.match(removal[0].message, fixFirst);
      runOxlint(root, {}, true);
      const fixed = read(file);
      assert.equal(
        fixed,
        source
          .replaceAll("\n", "\r\n")
          .replace("useMemo, ", "")
          .replace("useMemo(()=>make(a), [a])", "make(a)"),
      );
      assert.doesNotMatch(read("remove.tsx"), /useCache|useMemo/);
      assert.equal(read("keep.tsx"), remaining);
      const after = runOxlint(root).diagnostics;
      assert.deepEqual(
        after.filter((d) => d.file === "keep.tsx").map((d) => d.rule),
        ["no-manual-memoization"],
      );
      const pending = after.filter((d) => d.file === file);
      assert.equal(pending.length, 2);
      for (const d of pending) {
        assert.equal(d.rule, "no-dropped-memoization");
        assert.match(d.message, /custom hook/);
        assert.doesNotMatch(d.message, /--fix/);
      }
      runOxlint(root, {}, true);
      assert.equal(read(file), fixed);
    },
  );
});

test("forbid preserves the source even when inputs cannot be moved to module scope", () => {
  const source = panel("const key = make(a);", "read(key)");
  const localType = source.replace(
    "const key = make(a);",
    "type Local = string; const key = make(a as Local);",
  );
  assert.equal(analysis(localType).dropped.length, 1);
  for (const text of [
    localType,
    localType.replace("read(key)", "0"),
    source.replace("make(a)", "make(arguments[0].a)"),
    source
      .replace("make(a)", "make(a, later)")
      .replace("const result", "const later = 1; const result"),
    source.replace("const key", "if (!a) return null; const key"),
    source.replace("make(a)", "make(a, Date.now())"),
  ])
    assert.equal(plan(file, text, forbid), undefined, text);
  withProject({ [file]: localType }, forbid, (root) => {
    runOxlint(root, {}, true);
    assert.equal(readFileSync(join(root, "src", file), "utf8"), localType);
    const [report] = runOxlint(root).diagnostics;
    assert.equal(report.rule, "no-dropped-memoization");
    assert.match(report.message, /比較条件は \[a\].*"use memo".*custom hook/);
    assert.doesNotMatch(report.message, /--fix|useMemo|useCallback/);
  });
});

test("forbid shows the observed field comparison and leaves the boundary open", () => {
  const src = `import {useSortable, calc, columnId} from "./lib";
export function BoardColumn({column, allTasks}: {column:{id:string},allTasks:{columnId:string, id:string}[]}) {
  const tasks = allTasks.filter(task => task.columnId === column.id);
  const tasksIds = tasks.map(task => task.id);
  const sort = useSortable({id:column.id,column});
  return <div>{calc(sort, tasks, tasksIds)}</div>
}`;
  const manual = proposal(src).source;
  assert.deepEqual(deps(manual, "tasks"), ["allTasks", "column.id"]);
  assert.equal(plan(file, src, forbid), undefined);
  const reports = oxlint({ [file]: src }, forbid);
  assert.ok(reports.some((r) => /tasks.*\[allTasks, column.id\].*custom hook/.test(r.message)));
});

test("a shadowed memo import does not allow a wider move to hide a drop", () => {
  const src = panel("const key = make(a);").replace("Panel({a})", "Panel({a, useMemo})");
  assert.equal(analysis(src).dropped.length, 1);
  for (const mode of [forbid, config]) {
    assert.equal(plan(file, src, mode), undefined);
    const [drop] = oxlint({ [file]: src }, mode).filter((d) => d.rule === "no-dropped-memoization");
    assert.match(drop.message, /移す案.*\[a, b\].*移動しません/);
  }
});

test("moving a memo type argument must not introduce excess property errors", () => {
  const src = `import {useMemo} from "react";
type Scope={id:number};
export function Panel({a}:{a:number}) {const y=useMemo<Scope>(()=>({id:a,extra:1}), [a]);return <p>{y.id}</p>}`;
  for (const mode of [config, forbid]) {
    assert.equal(plan(file, src, mode), undefined);
    assert.match(plan(file, src.replace(",extra:1", ""), mode).source, /const y: Scope=/);
  }
});

test("an omitted insertion effect dependency is diagnosed in either preset", () => {
  const source =
    lib +
    'import {useInsertionEffect} from "react";export function Panel({a}){useInsertionEffect(()=>read(a),[]);return <div/>}';
  for (const mode of [config, forbid]) {
    const reports = oxlint({ [file]: source }, mode);
    assert.deepEqual(
      reports.map((r) => r.rule),
      ["exhaustive-deps"],
    );
    assert.match(reports[0].message, /'a'/);
  }
});

test("do not cache an array that accumulates entries across hooks", () => {
  const src = `import {useX} from "./lib";
export function useList(x:number){
  const items:number[]=[];
  items.push(x);
  const b=useX();
  if (b) items.push(b);
  return {items,b};
}`;
  assert.equal(analysis(src).dropped.length, 1);
  for (const mode of [config, forbid]) {
    assert.equal(plan(file, src, mode), undefined);
    const alias = src
      .replace("items.push(x);", "const more=items;more.push(x);")
      .replace("items.push(b)", "more.push(b)");
    assert.equal(plan(file, alias, mode), undefined);
  }
});

test("forbid leaves a shared destructuring intact for the author", () => {
  const src = `import {useState} from "react";import {metrics,calc} from "./lib";
export function Timeline({a}:{a:number}){
  const {row:px,mid}=metrics(a);
  const [b]=useState(0);
  const result=calc(px,mid,b);
  return <div>{result}</div>
}`;
  withProject({ [file]: src }, forbid, (root) => {
    const reports = runOxlint(root).diagnostics;
    assert.equal(reports.length, 2);
    for (const { message } of reports) assert.match(message, /custom hook/);
    runOxlint(root, {}, true);
    assert.equal(readFileSync(join(root, "src", file), "utf8"), src);
    assert.equal(runOxlint(root).diagnostics.length, 2);
  });
});

test("forbid can move and split in the same file as a pending hook decision", () => {
  const source =
    panel("const key = make(a);") +
    `
export function useValue(a) {
  const token = make(a);
  const [b] = useState(0);
  read(token);
  return token;
}
export function useRows() { return useData() ?? []; }
`;
  const edit = plan(file, source, forbid);
  assert.match(edit.source, /useState\(0\);\s+const token/);
  assert.match(edit.source, /const dataResult = useData\(\);/);
  assert.ok(edit.source.startsWith(panel("const key = make(a);")));
  assert.doesNotMatch(edit.source + edit.message, /useMemo|useCallback|"use memo"|usePanelKey/);
  assert.equal(analysis(edit.source).dropped.length, 1);
  assert.equal(plan(file, edit.source, forbid), undefined);
});

test("keep an indirect Effect input even if removing its memo gives identical JS", () => {
  const source =
    lib +
    `import React from "react";
export function View({a}) {
  const options = React.useMemo(() => ({a}), [a]);
  const alias = options;
  const run = React.useCallback(() => read(alias), [alias]);
  React.useEffect(() => run(), [run]);
  return <p>{options.a}</p>;
}`;
  const unwrapped = source.replace("React.useMemo(() => ({a}), [a])", "{a}");
  assert.equal(compileSource(file, source).code, compileSource(file, unwrapped).code);
  assert.equal(proposal(source), undefined);
  assert.ok(proposal(source.replace("React.useEffect(() => run(), [run]);", "read(run);")));
});

test("fix keeps a shared input of a standalone memo even when the generated JS is identical", () => {
  const source =
    lib +
    `import {useMemo} from "react";
export function View({a,x}) {
  const options={a};
  const run=useMemo(()=>({options}),[options]);
  const total=read(run,x);
  return read(total,options);
}`;
  withProject({ [file]: source }, config, (root) => {
    const read = () => readFileSync(join(root, "src", file), "utf8");
    runOxlint(root, {}, true);
    const fixed = read();
    assert.match(fixed, /options=useMemo\(.*\[a\]/);
    assert.equal(compileSource(file, source).code, compileSource(file, fixed).code);
    assert.equal(proposal(fixed), undefined);
    runOxlint(root, {}, true);
    assert.equal(read(), fixed);
    assert.deepEqual(runOxlint(root).diagnostics, []);
  });
});
