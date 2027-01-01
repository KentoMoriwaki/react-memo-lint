import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { reactMemoLintTrial } from "react-memo-lint";
import { oxlint, runOverride, runOxlint, withProject } from "./oxlint.mjs";

const rule = "no-effect-derived-dependencies";
const only = (reports) => reports.filter((d) => d.rule === rule);
const both = [{ manualMemoization: "selective" }, { manualMemoization: "forbid" }];
const reactTypes = `declare module "react" {
  export function useCallback<T>(fn:T,deps:readonly unknown[]):T;
  export function useMemo<T>(factory:()=>T,deps:readonly unknown[]):T;
  export function useEffect(cb:()=>void|(()=>void),deps:readonly unknown[]):void;
  export function useState<T>(initial:T):[T,(next:T)=>void];
}`;
const imports =
  'import React, {useEffect as observe, useState, useMemo, useCallback} from "react";\n';
const panel = (body) =>
  imports +
  `
import {useData as query} from "./hooks";
const {useInsertionEffect: insert} = React;
const layout = React.useLayoutEffect;
const stable = {id:0};
declare function read(...args:unknown[]):void;
declare function make(id:number): unknown;
export function View({id, items, active, ...rest}:{id:number; items:{id:number}[]; active:boolean; name:string}) {
${body}
return null;
}`;
function check(files, expected) {
  for (const mode of both) {
    const reports = only(oxlint(files, mode));
    assert.deepEqual(reports.map((r) => r.file).sort(), expected.toSorted());
    assert.ok(reports.every((r) => r.severity === "error"));
  }
}
test("report constructed values, opaque calls, aliases and local functions, independently of cache shape", () => {
  const cases = {
    object: "const x={id}",
    array: "const x=items.map(item=>item.id)",
    fn: "const x=()=>id",
    decl: "function x(){return id}",
    call: "const x=make(id)",
    alias: "const raw={id};const x=raw",
    destructure: "const {x}=factory(id)",
    rest: "const x=rest",
    fallback: "const {x=[]}=query()",
    instance: "const x=new Set(items)",
    typed: "const x = {id} as const",
    conditional: "const x=active?items:[]",
    projection: "const x=make(id).child",
  };
  const files = Object.fromEntries(
    Object.entries(cases).map(([k, s]) => [k + ".tsx", panel(s + "; observe(()=>read(x),[x]);")]),
  );
  files["inline.tsx"] = panel("insert(()=>read(id),[{id}]); layout(()=>read(id),[()=>id]);");
  files["unstable.tsx"] = panel("let x; if(active)x={id}; observe(()=>read(x),[x]);");
  check(files, [...Object.keys(files), "inline.tsx"]);
});

test("allow primitive calculations, projections and hook results; respect shadowing", () => {
  check(
    {
      "input.tsx":
        panel(`
  const {data}=query();
  const [state]=useState({});
  const alias=items;
  const n=items.map(i=>i.id).length;
  const on=id===n;
  const row=makeString(id);
  const x = active ? row : null;
  const size = Math.round(id);
  const raw=readKey(id);
  const memo=useMemo(()=>({id}),[id]);
  const action=useCallback(()=>read(id),[id]);
  observe(()=>read(on),[stable, state, alias, data.obj, memo, action, n, on, row, x, size, raw]);
  function local(observe: any){const opts={id};observe(()=>read(opts),[opts]);}
`) +
        `
declare function makeString(n:number):string;
declare function readKey(n:number):boolean | number | string | undefined;`,
      "hook.tsx":
        panel("const ids=useIds(items); observe(()=>read(ids),[ids]);") +
        'function useIds(items:{id:number}[]){"use memo";return items.map(item=>item.id)}',
    },
    [],
  );
});

test("report strings assembled only for Effects, including comparison-only keys", () => {
  const cases = {
    template: "const key=`id:${id}`",
    raw: "const key=String.raw`id:${id}`",
    plus: 'const key="item-" + id + ":" + active',
    append: 'let key="item:"; key+=id',
    assign: 'let key:string; key="item:" + id',
    typedPlus: "const a=String(id); const b=String(active); const key=a+b",
    concat: 'const key="id:".concat(String(id))',
    json: "const key=JSON.stringify(items)",
    method: 'const key=globalThis.JSON["stringify"](items) ?? ""',
    renamed: "const {stringify: encode}=JSON; const key=encode(items)",
    alias: "const data=JSON.stringify(items); const key=data as string",
    join: 'const key=items.map(i=>i.id).join(",")',
    optional: 'const key=active ? items.join() : ""',
    arrayString: "const key=String(items.map(i=>i.id))",
    arrayMethod: "const key=items.map(i=>i.id).toString()",
    memoAlias: 'const key=useMemo(()=>{const label="item:"+id;return label},[id])',
    memo: "const key=useMemo(()=>{return JSON.stringify(items)},[items])",
  };
  const files = Object.fromEntries(
    Object.entries(cases).map(([k, s]) => [
      k + ".tsx",
      panel(s + "; observe(()=>read(key),[key]);"),
    ]),
  );
  files["inline.tsx"] = panel("layout(()=>read(items),[items.join()]);");
  files["depsOnly.tsx"] = panel("const key=JSON.stringify(items); insert(()=>read(items),[key]);");
  files["named.tsx"] = panel(
    "const key=JSON.stringify(items);function run(){read(key)} observe(run,[key]);",
  );
  files["callback.tsx"] = panel(
    "const key=JSON.stringify(items);const run=useCallback(()=>read(key),[key]);observe(run,[key]);",
  );
  files["two.tsx"] = panel(
    "const key=JSON.stringify(items);layout(()=>read(key),[key]);observe(()=>read(key),[key]);",
  );
  for (const mode of both)
    withProject(files, mode, (root) => {
      const reports = only(runOxlint(root).diagnostics);
      assert.deepEqual(
        reports.map((r) => r.file).sort(),
        [...Object.keys(files), "callback.tsx", "two.tsx"].sort(),
      );
      assert.ok(
        reports.every((r) =>
          /Effect の中で組み立て|useCallback の依存に使う文字列/.test(r.message),
        ),
      );
      runOxlint(root, {}, true);
      for (const [file, source] of Object.entries(files))
        assert.equal(readFileSync(join(root, "src", file), "utf8"), source);
    });
});

test("allow shared strings, normalization, numeric addition and shadowed names", () => {
  check(
    {
      "shared.tsx": panel(`
      const label = "item:" + id;
      const json = JSON.stringify(items);
      const alias = json;
      const send = () => read(alias);
      const title = items.join();
      observe(()=>read(label,JSON.parse(json),title),[label,json,title]);
      return <button onClick={send} title={title}>{label}</button>;
    `),
      "return.tsx": panel("const key=items.join();observe(()=>read(key),[key]);return key;"),
      "other.tsx": panel("const key=JSON.stringify(items);read(key);observe(()=>read(key),[key]);"),
      "simple.tsx": panel(`
      const JSON={stringify:(n:number)=>String(n).trim()};
      const key=JSON.stringify(id);
      const name=rest.name.trim();
      let num=id+1; num+=id;
      const ok=id===num;
      const label=active?"on":"off";
      observe(()=>read(key,name,num,ok,label),[key,name,num,ok,label]);
    `),
    },
    [],
  );
});

const project = (body) => `import {useEffect} from "react";
export function View({items, id, connect}: {items:{id:number}[]; id:number; connect:(x:unknown)=>()=>void}){
 ${body}
}`;
test("move an Effect-only declaration, keep cleanup and other dependencies, and reach a fixed point", () => {
  const files = {
    "fn.tsx": project("const send = () => connect(id); useEffect(()=>send(),[send]); return null;"),
    "object.tsx": project(
      "const options = {id}; useEffect(()=>connect(options),[options,connect]); return null;",
    ),
    "list.tsx": project(
      "const ids = items.map(i=>i.id); useEffect(()=>{return connect(ids)},[connect,ids]); return null;",
    ),
  };
  for (const mode of both)
    withProject(files, mode, (root) => {
      const read = (f) => readFileSync(join(root, "src", f + ".tsx"), "utf8");
      assert.equal(only(runOxlint(root).diagnostics).length, 3);
      runOxlint(root, {}, true);
      assert.match(read("fn"), /useEffect.*const send.*return .*send.*\[connect, id\]/);
      const output = [read("list"), read("object")];
      assert.match(
        output[0],
        /useEffect\(\(\)=>\{\s*const ids = items.map.*return connect\(ids\).*\[connect,items\]/,
      );
      assert.match(
        output[1],
        /useEffect\(\(\)=>\s*\{\s*const options = \{id\}; return \(connect\(options\)\);.*\[id,connect\]/,
      );
      assert.deepEqual(runOxlint(root).diagnostics, []);
      runOxlint(root, {}, true);
      assert.deepEqual([read("list"), read("object")], output);
    });
});

test("share a simple calculation with useMemo in selective; leave hook design to the author in forbid", () => {
  const source = project(
    "const ids = items.map(i=>i.id); useEffect(()=>connect(ids), [ids,connect]); return ids.length;",
  );
  for (const mode of both)
    withProject({ "view.tsx": source }, mode, (root) => {
      const read = () => readFileSync(join(root, "src/view.tsx"), "utf8");
      const [issue] = only(runOxlint(root).diagnostics);
      assert.match(issue.message, /Effect の中で計算.*計算元/);
      runOxlint(root, {}, true);
      const after = read();
      if (mode.manualMemoization === "forbid") {
        assert.match(issue.message, /"use memo"/);
        assert.equal(after, source);
      } else {
        assert.match(after, /useMemo\(.*items.map.*\[items\]/);
        assert.deepEqual(runOxlint(root).diagnostics, []);
      }
      runOxlint(root, {}, true);
      assert.equal(read(), after);
    });
});

test("do not move a factory, capture a shadow, mutate a memo, lose comments or introduce a conditional hook", () => {
  const files = Object.fromEntries(
    [
      "const x=make(id);useEffect(()=>connect(x),[x,connect]);",
      "const x={id};useEffect(()=>{const id=1;return connect(x)},[x,connect]);",
      "const x={id};x.id++;useEffect(()=>connect(x),[x,connect]);",
      "const x={id};useEffect(()=> /*important*/ connect(x),[x,connect]);",
      "if(!id)return null;const x={id};useEffect(()=>connect(x),[x,connect]);return x.id;",
    ].map((s, i) => [i + ".tsx", project(s + "return null;")]),
  );
  files["default.tsx"] = project(
    "const ids=items.map(i=>i.id); useEffect(()=>connect(ids),[ids,connect]); return null;",
  ).replace("{items, id", "{items=[], id");
  withProject(files, {}, (root) => {
    assert.equal(only(runOxlint(root).diagnostics).length, Object.keys(files).length);
    runOxlint(root, {}, true);
    for (const [name, text] of Object.entries(files))
      assert.equal(readFileSync(join(root, "src", name), "utf8"), text);
  });
});

test("render-only edits, a parent callback and a fetch all require an explicit Effect input", () => {
  const files = {
    "prices.tsx": `import { useEffect, useState } from "react";
export function Total({ items, load }: { items: { id: number }[]; load: (ids: number[]) => Promise<Record<number, number>> }) {
  const [prices, setPrices] = useState<Record<number, number>>({});
  const ids = items.map(item => item.id);
  const total = ids.reduce((sum, id) => sum + (prices[id] ?? 0), 0);
  useEffect(() => { load(ids).then(setPrices); }, [ids, load]);
  return total;
}`,
    "connect.tsx": project(`
  const ids = items.map(item => item.id);
  const visible = ids.filter(value => value === id);
  useEffect(() => connect(ids), [ids, connect]);
  return visible.length;`),
    "parent.tsx": `import { useEffect } from "react";
export function Total({ items, prices, request }: { items: { id: number }[]; prices: Record<number,number>; request: (ids: number[]) => void }) {
  const ids = items.map(item => item.id);
  const total = ids.reduce((sum, id) => sum + (prices[id] ?? 0), 0);
  useEffect(() => { request(ids); }, [ids, request]);
  return total;
}`,
  };
  for (const mode of both)
    withProject(
      {
        ...files,
        "react.d.ts": reactTypes,
      },
      mode,
      (root) => {
        assert.deepEqual(
          only(runOxlint(root).diagnostics)
            .map((r) => r.file)
            .sort(),
          Object.keys(files).sort(),
        );
        runOxlint(root, {}, true);
        if (mode.manualMemoization === "selective") {
          assert.deepEqual(runOxlint(root).diagnostics, []);
        } else {
          for (const [name, source] of Object.entries(files))
            assert.equal(readFileSync(join(root, "src", name), "utf8"), source);
        }
      },
    );
});

test("do not broaden the inputs of a selection with --fix", () => {
  const source = `import {useEffect} from "react";
type Item={id:number};
export function View({items,id,index,active,sync}:{items:Item[],id:number,index:Map<number,Item>,active:boolean,sync:(x:unknown)=>void}){
  const selected=items.find(item=>item.id===id);
  useEffect(()=>sync(selected),[selected,sync]);
  const first=items.at(0);
  const current=index.get(id);
  const choice=active?items[0]:items[1];
  const fallback=items[0]??null;
  const row=items[id];
  useEffect(()=>sync([first,current,choice,fallback,row]),[first,current,choice,fallback,row,sync]);
  return null;
}`;
  for (const mode of both)
    withProject({ "view.tsx": source }, mode, (root) => {
      const reports = only(runOxlint(root).diagnostics);
      assert.equal(reports.length, 6);
      assert.ok(reports.every((r) => /余計に動く場合.*メモ化/.test(r.message)));
      runOxlint(root, {}, true);
      assert.equal(readFileSync(join(root, "src/view.tsx"), "utf8"), source);
    });
});

test("memoize the selection when depending on the entire array would run the Effect too often", () => {
  for (const mode of both) {
    const selective = mode.manualMemoization === "selective";
    const source = `import { useEffect${selective ? ", useMemo" : ""} } from "react";
type Item={id:number};
declare function sync(item:Item|undefined):void;
${selective ? "" : 'function useSelectedItem(items:Item[],id:number){"use memo";return items.find(item=>item.id===id);}'}
export function View({items,id}:{items:Item[],id:number}){
  const selected=${selective ? "useMemo(()=>items.find(item=>item.id===id),[items,id])" : "useSelectedItem(items,id)"};
  useEffect(()=>{sync(selected)},[selected]);
  return null;
}`;
    withProject({ "view.tsx": source, "react.d.ts": reactTypes }, mode, (root) => {
      runOxlint(root, {}, true);
      assert.deepEqual(runOxlint(root).diagnostics, []);
      assert.equal(readFileSync(join(root, "src/view.tsx"), "utf8"), source);
    });
  }
});

test("check every memo and callback, once per dependency site even across multiple Effects", () => {
  const chain = panel(`
  const {useMemo: useBox} = React;
  const raw = items.map(i=>i.id);
  const box = useBox(()=>({raw}), [raw] as const);
  const {raw: ids} = box;
  const action = React.useCallback(()=>read(ids), [ids]);
  const alias = action!;
  const wrapped = useMemo(()=>({alias}), [alias]);
  observe(()=>read(wrapped.alias), [wrapped.alias]);
  insert(()=>read(wrapped), [wrapped]);
  layout(()=>alias(), [alias]);`);
  const callback = panel(`
  const send = () => read(id);
  const run = useCallback(()=>send(), [send]);
  observe(()=>run(), [run]);`);
  const files = {
    "chain.tsx": chain,
    "callback.tsx": callback,
    "unrelated.tsx": panel(`
      const raw = items.map(i=>i.id);
      const box = useMemo(()=>({raw}), [raw]);
      const run = useCallback(()=>read(raw), [raw]);
      read(box,run);
      observe(()=>read(id), [id]);`),
    "inputs.tsx": panel(`
      const raw = items.map(i=>i.id);
      const result = query(raw);
      const size = raw.length;
      const box = useMemo(()=>({result,size,items}), [result,size,items]);
      observe(()=>read(box), [box]);`),
    "custom.tsx":
      panel(`
      const raw = items.map(i=>i.id);
      const box = useBox(raw);
      observe(()=>read(box), [box]);`) + 'function useBox(raw:number[]){"use memo";return {raw}}',
    "shadow.tsx": panel(`
      const useMemo = query;
      const raw = {id};
      const box = useMemo(()=>raw, [raw]);
      observe(()=>read(box), [box]);`),
  };
  for (const mode of both) {
    const reports = only(oxlint(files, mode));
    assert.equal(reports.length, 4);
    const unrelated = reports.filter((r) => r.file === "unrelated.tsx");
    assert.equal(unrelated.length, 2);
    assert.ok(unrelated.some((r) => r.message.startsWith("useMemo の依存配列")));
    assert.ok(unrelated.some((r) => r.message.startsWith("useCallback の依存配列")));
    for (const [file, name, dep] of [
      ["chain.tsx", "useMemo", "raw"],
      ["callback.tsx", "useCallback", "send"],
    ]) {
      const issue = reports.find((r) => r.file === file);
      assert.match(issue.message, new RegExp(name + " の中で計算.*計算元"));
      assert.match(issue.message, mode.manualMemoization === "forbid" ? /"use memo"/ : /メモ化/);
      const line = files[file].split("\n")[issue.line - 1];
      assert.equal(issue.column, line.indexOf("[" + dep + "]") + 2);
    }
  }
});

test("require visible dependency lists on standalone memos, including through import aliases", () => {
  const files = Object.fromEntries(
    ["", ", deps", ", [...deps]", ", [,id]"].map((args, i) => [
      i + ".tsx",
      panel(`
        const deps = [id];
        const box = useBox(()=>({id})${args});
        read(box);`) + '\nimport {useMemo as useBox} from "react";',
    ]),
  );
  for (const mode of both) {
    const reports = only(oxlint(files, mode));
    assert.deepEqual(reports.map((r) => r.file).sort(), Object.keys(files));
    assert.ok(reports.every((r) => /useMemo の依存を確認できません/.test(r.message)));
  }
});

test("stabilize the input to a memo or callback without rewriting the Effect", () => {
  const prices = `import { useEffect, useMemo, useState } from "react";
declare function fetchPrices(ids:number[]):Promise<Record<number,number>>;
export function Total({items}:{items:{id:number}[]}) {
  const [prices, setPrices] = useState<Record<number,number>>({});
  const ids = items.map(item => item.id);
  const total = ids.reduce((sum, id) => sum + (prices[id] ?? 0), 0);
  const query = useMemo(() => ({ ids, sort: "asc" }), [ids]);
  useEffect(() => { fetchPrices(query.ids).then(setPrices); }, [query]);
  return total;
}`;
  const callback = project(`
  const options = {id};
  const run = useCallback((n:number)=>connect([options,n]), [options,connect]);
  useEffect(()=>run(id), [run,id]);
  return null;`).replace("{useEffect}", "{useEffect,useCallback}");
  const fn = project(`
  const send = () => connect(id);
  const box = useMemo(()=>({send}), [send]);
  useEffect(()=>box.send(), [box]);
  return null;`).replace("{useEffect}", "{useEffect,useMemo}");
  for (const mode of both)
    withProject(
      {
        "prices.tsx": prices,
        "fn.tsx": fn,
        "callback.tsx": callback,
        "react.d.ts": reactTypes,
      },
      mode,
      (root) => {
        const read = () =>
          ["prices", "callback", "fn"].map((name) =>
            readFileSync(join(root, "src", name + ".tsx"), "utf8"),
          );
        assert.equal(only(runOxlint(root).diagnostics).length, 3);
        runOxlint(root, {}, true);
        const after = read();
        if (mode.manualMemoization === "selective") {
          assert.equal(
            after[0],
            prices.replace(
              "items.map(item => item.id)",
              "useMemo(() => (items.map(item => item.id)), [items])",
            ),
          );
          assert.match(after[1], /options = useMemo\(.*\{id\}.*\[id\]/);
          assert.match(after[2], /box = useMemo\(.*const send = .*connect\(id\).*\[connect, id\]/);
          assert.deepEqual(runOxlint(root).diagnostics, []);
        } else assert.deepEqual(after, [prices, callback, fn]);
        runOxlint(root, {}, true);
        assert.deepEqual(read(), after);
      },
    );
});

test("distinguish callback-only and shared strings in callback dependencies", () => {
  const body = `
    const key = JSON.stringify(items);
    const run = useCallback(()=>read(key), [key]);
    observe(()=>run(), [run]);`;
  check(
    {
      "only.tsx": panel(body),
      "shared.tsx": panel(body + "read(key);"),
    },
    ["only.tsx"],
  );
});

test("trial checks standalone memo and callback inputs without fixes or repair steps", () => {
  const source = `import { useCallback, useMemo } from "react";
export function View({ id, send }: { id: number; send: (value: unknown) => void }) {
  const options = { id };
  const box = useMemo(() => ({ options }), [options]);
  const ids = [id];
  const run = useCallback(() => send([box, ids]), [box, ids, send]);
  return <button onClick={run} />;
}`;
  for (const configured of [false, true]) {
    withProject({ "view.tsx": source, "react.d.ts": reactTypes }, {}, (root) => {
      if (!configured) {
        unlinkSync(join(root, "react-memo.config.json"));
        unlinkSync(join(root, "tsconfig.json"));
      }
      const read = () => readFileSync(join(root, "src/view.tsx"), "utf8");
      const trial = (fix) =>
        runOverride(root, reactMemoLintTrial(), fix).diagnostics.sort((a, b) => a.line - b.line);
      const reports = trial(false);
      assert.deepEqual(
        reports.map((d) => [d.rule, d.severity, d.line]),
        [
          [rule, "warning", 4],
          [rule, "warning", 6],
        ],
      );
      assert.match(reports[0].message, /^useMemo の依存配列/);
      assert.match(reports[1].message, /^useCallback の依存配列/);
      for (const report of reports) assert.doesNotMatch(report.message, /--fix|自動修正|手順|{{/);
      assert.deepEqual(trial(true), reports);
      assert.equal(read(), source);
      if (configured) {
        runOxlint(root, {}, true);
        assert.match(read(), /box = useMemo.*const options/);
        assert.match(read(), /ids = useMemo/);
        assert.deepEqual(runOxlint(root).diagnostics, []);
      }
    });
  }
});

test("allow primitive memo inputs, normalization and shared strings; report dedicated keys", () => {
  check(
    {
      "values.tsx": panel(`
      const n = items.map(i=>i.id).length;
      const ok = n > 1;
      const normalized = rest.name.trim();
      const title = items.join();
      const box = useMemo(()=>({n,ok,normalized,title}), [n,ok,normalized,title]);
      const send = useCallback(()=>read(n,ok,normalized,title), [n,ok,normalized,title]);
      read(box,send,title);`),
      "key.tsx": panel(`
      const key=items.join();
      const box=useMemo(()=>({key}),[key]);
      read(box);`),
      "compare.tsx": panel(`
      const send=useCallback(()=>read(items), [JSON.stringify(items)]);
      read(send);`),
      "inline.tsx": panel(`
      const list=useMemo(()=>items, [{id}, [id], ()=>id]);
      read(list);`),
    },
    ["key.tsx", "compare.tsx", "inline.tsx", "inline.tsx", "inline.tsx"],
  );
});
