import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { oxlint, runOxlint, withProject } from "./oxlint.mjs";

const rule = "no-effect-derived-dependencies";
const only = (reports) => reports.filter((d) => d.rule === rule);
const both = [{ manualMemoization: "selective" }, { manualMemoization: "forbid" }];
const reactTypes = `declare module "react" {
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
  const title=items.map(i=>i.id).join(",");
  const text=JSON.stringify(items);
  const row=makeString(id);
  const x = active ? title : null;
  const size = Math.round(id);
  const raw=readKey(id);
  const memo=useMemo(()=>({id}),[id]);
  const action=useCallback(()=>read(id),[id]);
  observe(()=>read(text),[stable, state, alias, data.obj, memo, action, n, on, title, text, row, x, size, raw]);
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

test("flag serialization only when the matching dependency is restored inside the Effect", () => {
  const cases = {
    arrayString: 'const key=String(items.map(i=>i.id));observe(()=>read(key.split(",")),[key])',
    arrayMethod: 'const key=items.map(i=>i.id).toString();observe(()=>read(key.split(",")),[key])',
    json: "const key=JSON.stringify(items); observe(()=>read(JSON.parse(key)), [key])",
    fallback:
      'const key=globalThis.JSON.stringify(items) ?? ""; observe(()=>read(JSON.parse(key || "[]")), [key])',
    method:
      'const key=JSON["stringify"](items);const run=useCallback(()=>read(JSON["parse"](key)),[key]); observe(run,[key])',
    alias:
      "const data=JSON.stringify(items); const key=data; layout(()=>{const raw=key; read(JSON.parse(raw))}, [key])",
    memo: "const key=useMemo(()=>JSON.stringify(items),[items]); insert(()=>read(JSON.parse(key)), [key])",
    named:
      "const {parse:decode,stringify:encode}=JSON; const key=encode(items); function run(){ read(decode(key)) } observe(run,[key])",
    join: 'const key=items.map(i=>i.id).join(","); observe(()=>read(key.split(",")), [key])',
  };
  const files = Object.fromEntries(Object.entries(cases).map(([k, s]) => [k + ".tsx", panel(s)]));
  const bad = Object.keys(files);
  files["valid.tsx"] = panel(`
 const key=JSON.stringify(items);
 const raw=String(id);
 observe(()=>read(raw.split(",")),[raw]);
 observe(()=>{read(key,JSON.parse(raw));}, [key,raw]);
 observe(()=>{const key='[]';read(JSON.parse(key))},[key]);
 const title=items.map(i=>i.id).join(",");
 observe(()=>read(title.split("/")),[title]);`);
  for (const mode of both)
    withProject(files, mode, (root) => {
      const reports = only(runOxlint(root).diagnostics);
      assert.deepEqual(reports.map((r) => r.file).sort(), bad.toSorted());
      assert.ok(reports.every((r) => r.message.includes("復元")));
      runOxlint(root, {}, true);
      for (const file of bad)
        assert.equal(readFileSync(join(root, "src", file), "utf8"), files[file]);
    });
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

test("allow selections from existing inputs without broadening Effect dependencies", () => {
  const source = `/// <reference lib="es2023.array" />
import { useEffect, useRef } from "react";
type Item = {id: number};
declare function useData():{data?:Item[]};
type Props = {
  items: Item[]; other?: readonly Item[]; enabled: boolean; id: number;
  index: ReadonlyMap<number, Item>; cache: WeakMap<Item, Item>;
  pair: readonly [Item, Item]; sync: (...args: unknown[]) => void;
};
export function View({items, other, enabled, id, index, cache, pair, sync}: Props) {
  const alias = items;
  const selected = alias.find(item => item.id === id);
  const fallback = other?.findLast(x => x.id === id) ?? pair.at(0);
  const first = (other ?? []).at(0);
  const {data: list = []} = useData();
  const last = list.at(-1);
  const fromMap = index.get(id) || cache.get(items[0]);
  const choice = enabled ? selected : fallback;
  const row = enabled && choice;
  const ref = useRef(null);
  const target = selected ?? ref;
  useEffect(() => sync(selected, fallback, first, last, fromMap, row, target),
    [selected, fallback, first, last, fromMap, row, target, sync]);
  return null;
}`;
  for (const mode of both)
    withProject({ "view.tsx": source }, mode, (root) => {
      assert.deepEqual(only(runOxlint(root).diagnostics), []);
      runOxlint(root, {}, true);
      assert.equal(readFileSync(join(root, "src/view.tsx"), "utf8"), source);
    });
});

test("a selector must read an existing collection and every possible result must be safe", () => {
  const cases = {
    inline: "const x = items.map(i=>({...i})).find(i=>i.id===id)",
    alias: "const fresh = items.map(i=>({...i})); const list=fresh; const x=list.at(0)",
    pushed: "const list:{id:number}[]=[]; list.push({id}); const x=list.find(i=>i.id===id)",
    factory: "const x = (make(id) as typeof items).find(i=>i.id===id)",
    map: "const x = new Map([[id,{id}]]).get(id)",
    opaque: "const x = (items as any).find((i:any)=>i.id===id)",
    conditional: "const x = active ? {id} : items[0]",
    logical: "const x = active && make(id)",
    fallback: "const x = items.find(i=>i.id===id) ?? {id}",
    defaultList: "const {data=[{id}]} = query(); const x = (data as typeof items).at(0)",
    or: "const x = make(id) || items[0]",
    empty: "const x = active ? items : []",
    customFind: "const x = (items as unknown as {find():object}).find()",
    customGet:
      "interface Map { get(id:number):object }; const x = (items as unknown as Map).get(id)",
  };
  const files = Object.fromEntries(
    Object.entries(cases).map(([k, s]) => [k + ".tsx", panel(s + "; observe(()=>read(x),[x]);")]),
  );
  check(files, Object.keys(files));
});

test("keep the memo that supplies a collection through a selection and a conditional", () => {
  const source = `import { useEffect, useMemo } from "react";
export function View({items,id,enabled,sync}: {items:{id:number}[],id:number,enabled:boolean,sync:(x:unknown)=>void}) {
  const rows = useMemo(() => items.map(i=>({id:i.id})), [items]);
  const selected = enabled ? rows.find(i=>i.id===id) : null;
  useEffect(()=>sync(selected),[selected,sync]);
  return null;
}`;
  withProject({ "view.tsx": source, "react.d.ts": reactTypes }, {}, (root) => {
    runOxlint(root, {}, true);
    assert.equal(readFileSync(join(root, "src/view.tsx"), "utf8"), source);
    assert.deepEqual(runOxlint(root).diagnostics, []);
  });
});

test("guide opaque selectors to narrower inputs or an explicit pure calculation", () => {
  for (const mode of both) {
    const selective = mode.manualMemoization === "selective";
    const source = `import { useEffect } from "react";
type Item={id:number};
declare function lookup(items:Item[], id:number):Item | undefined;
declare function sync(item:Item|undefined):void;
export function View({items,id}:{items:Item[],id:number}){
  const selected=lookup(items,id);
  useEffect(()=>{sync(selected)},[selected]);
  return null;
}`;
    const [report] = only(oxlint({ "view.tsx": source }, mode));
    assert.match(report.message, /余計に動く場合.*既存の要素/);
    const fixed = selective
      ? source
          .replace("import { useEffect", "import { useMemo, useEffect")
          .replace("=lookup(items,id);", "=useMemo(()=>lookup(items,id),[items,id]);")
      : source.replace("=lookup(items,id);", "=useSelectedItem(items,id);") +
        '\nfunction useSelectedItem(items:Item[],id:number){"use memo";return lookup(items,id);}';
    assert.deepEqual(oxlint({ "view.tsx": fixed }, mode), []);
  }
});
