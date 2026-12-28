import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeSource } from "react-memo-lint/analysis";
import { check } from "../scripts/memo-scope/check.mjs";

const file = "scope-example.tsx";
const imports = 'import {build, finish, useData} from "lib";\n';
const orderOnly = { orderOnly: true };

function component(body) {
  return (
    imports +
    `export function Card({a,b,c}) {
    const item = build(a);
    ${body}
    return <div data-x={result} data-y={extra} />;
  }`
  );
}

test("follow an alias across unrelated work and compare the same sites on one line", () => {
  const source = component(
    "const alias = item; const extra = build(c); const result = finish(alias,b);",
  );
  const {
    reports: [report],
  } = check(file, source, orderOnly);
  assert.deepEqual(report.moves, [
    { before: ["L4 extra", "L4 result"], after: ["L4 result", "L4 extra"] },
  ]);
  assert.deepEqual(
    report.changes.map((c) => [c.name, c.before, c.after, c.removed]),
    [
      ["item", 3, 2, ["c"]],
      ["alias", 3, 2, ["c"]],
      ["result", 3, 2, ["c"]],
    ],
  );
});

test("keep the whole path back to a mutating consumer inside the group", () => {
  const source = component(
    "const width = item.length; const extra = build(c); const result = finish(item,b,width);",
  );
  const {
    reports: [report],
  } = check(file, source, orderOnly);
  assert.deepEqual(report.moves[0].after, ["L4 result", "L4 extra"]);
  assert.deepEqual(
    report.changes.map((c) => c.name),
    ["item", "width", "result"],
  );
});

test("a wide but inseparable guard and a hook boundary need no suggestion", () => {
  for (const source of [
    component("const extra = item.length; const result = finish(item,b,c,extra);"),
    component("const extra = useData(c); const result = finish(item,b);"),
    component("const extra = build(c); const result = finish(item,b,extra);"),
  ])
    assert.deepEqual(check(file, source, orderOnly).reports, []);
});

test("discard an order that compiles but removes no root input", () => {
  const source = component("const extra = build(a); const result = finish(item,b);");
  const { reports, candidates, compiles } = check(file, source, orderOnly);
  assert.equal(candidates, 1);
  assert.equal(compiles, 2);
  assert.deepEqual(reports, []);
});

test("an inner cache is the producer of the function exported by an outer cache", () => {
  const source = component("function extra(){return build(c)} const result = finish(item,b);");
  const rows = analyzeSource(file, source).functions[0].computations;
  assert.deepEqual(rows.find((r) => r.name === "extra").deps, ["c"]);
  const {
    reports: [report],
  } = check(file, source, orderOnly);
  assert.deepEqual(
    report.changes.map((c) => c.name),
    ["item", "result"],
  );
});

function typed(type, params = "a,b") {
  return (
    imports +
    `declare function convert(input: string): ${type};
export function Badge({${params}}){
  const token = convert(a);
  const result = finish(token,b);
  return <span>{result}</span>;
}`
  );
}

test("cut typed primitive edges once at the declaration and verify the producer", () => {
  for (const [type, pattern] of [
    ["string", /String\(tokenValue\)/],
    ["number", /Number\(tokenValue\)/],
    ["boolean", /Boolean\(tokenValue\)/],
    ['"hot" | "cold"', /String\(tokenValue\) as typeof tokenValue/],
    ["string | undefined", /tokenValue === undefined \? undefined : String\(tokenValue\)/],
  ]) {
    const source = typed(type);
    assert.deepEqual(check(file, source, orderOnly).reports, []);
    const {
      reports: [report],
    } = check(file, source);
    assert.deepEqual(report.moves, []);
    const [{ replacement }] = report.conversions;
    assert.match(replacement, pattern);
    assert.equal(replacement.match(/convert\(a\)/g).length, 1);
    assert.deepEqual(report.changes, [
      { line: 4, name: "token", before: 2, after: 1, removed: ["b"] },
    ]);
    const after = analyzeSource(file, source.replace("const token = convert(a);", replacement));
    assert.deepEqual(after.functions[0].computations.find((r) => r.name === "tokenValue").deps, [
      "a",
    ]);
  }
});

test("skip ambiguous types, objects, and shadowed conversion functions", () => {
  for (const type of ["unknown", "any", "object", "string | number", "string | null"]) {
    assert.deepEqual(check(file, typed(type)).reports, []);
  }
  assert.deepEqual(check(file, typed("string", "a,b,String")).reports, []);
});

test("multiple candidate functions share one verification transform despite shifted offsets", () => {
  const source =
    typed("string | undefined") +
    "\n" +
    component("const extra = build(c); const result = finish(item,b);").slice(imports.length);
  const { reports, compiles } = check(file, source.replaceAll("\n", "\r\n"));
  assert.equal(compiles, 2);
  assert.deepEqual(
    reports.map((r) => r.name),
    ["Badge", "Card"],
  );
  assert.equal(reports[0].conversions.length, 1);
  assert.equal(reports[1].moves.length, 1);
});

test("reject a cheaper group if an intervening render call becomes unconditional", () => {
  const source = component("const extra = String(c); const result = finish(item,b);");
  const { candidates, reports } = check(file, source, orderOnly);
  assert.equal(candidates, 1);
  assert.deepEqual(reports, []);
});

test("verify the combined proposal and preserve the independent order", () => {
  const source =
    imports +
    `declare function encode(s: string): string;
export function Card({a,b,c,d}) {
  const token = encode(a);
  const item = build(b);
  const extra = build(c);
  const result = finish(token,item,d);
  return <div data-x={result} data-y={extra}/>;
}`;
  const {
    compiles,
    reports: [report],
  } = check(file, source);
  assert.equal(compiles, 3);
  assert.deepEqual(report.alternatives, check(file, source, orderOnly).reports);
  assert.equal(report.conversions.length, 1);
  assert.deepEqual(report.moves[0].after, ["L7 result", "L6 extra"]);
  assert.deepEqual(
    report.changes.map((c) => [c.name, c.before, c.after]),
    [
      ["token", 4, 1],
      ["item", 4, 3],
      ["result", 4, 3],
    ],
  );
});

test("a rejected conversion does not mask a valid order in the same component", () => {
  const source =
    imports +
    `declare function encode(input:string): string;
export function Panel({a,b,c,d,e}){
  const item=build(a);
  const extra=build(c);
  const result=finish(item,b);
  const count=encode(d).length;
  const label=finish(count,e);
  return <div data-x={result} data-y={extra} data-label={label}/>;
}`;
  const baseline = check(file, source, orderOnly);
  const combined = check(file, source);
  assert.equal(baseline.reports.length, 1);
  assert.equal(combined.candidates, 2);
  assert.deepEqual(combined.reports, baseline.reports);
});

test("direct callback comparisons can shrink even when expanded root sets stay equal", () => {
  const source =
    imports +
    `declare function pair(key:string): {tag:string, payload:object};
export function Tile({a,b,d,e,f}){
  const item=build(a);
  function show(){return finish(tag)}
  function forward(){return finish(show,d)}
  const {tag,payload}=pair(b);
  const result=finish(payload,item,e,f);
  return <div data-x={result} onClick={forward} onFocus={show}/>;
}`;
  const {
    reports: [report],
  } = check(file, source);
  assert.deepEqual(report.changes, []);
  assert.deepEqual(report.moves[0].after, ["L7 tag, payload", "L5 show", "L6 forward"]);
  assert.deepEqual(report.conversions, [
    {
      line: 7,
      replacement: "const {tag: tagValue,payload}=pair(b);\nconst tag = String(tagValue);",
    },
  ]);
  assert.deepEqual(report.comparisons, [
    { line: 5, name: "show", before: 5, after: 1, inputs: ["tag"] },
    { line: 6, name: "forward", before: 5, after: 2, inputs: ["d", "show"] },
  ]);
});

test("destructuring retains property aliases, sibling sites and single evaluation", () => {
  const source =
    imports +
    `declare function parseItem(key:string): {tag:string, amount:number, detail:object};
export function Item({a,b}){
  const {tag: label,amount,detail}=parseItem(a);
  const result=finish(label,amount,b);
  return <div data-x={result} data-y={detail}/>;
}`;
  const {
    reports: [report],
  } = check(file, source);
  assert.equal(
    report.conversions[0].replacement,
    "const {tag: labelValue,amount: amountValue,detail}=parseItem(a);\nconst label = String(labelValue);\nconst amount = Number(amountValue);",
  );
  assert.deepEqual(report.changes.map((c) => c.name).sort(), ["amount", "detail", "label"]);
  assert.deepEqual(report.widerComparisons, [{ line: 5, name: "result", before: 2, after: 3 }]);
  const defaults = source.replace("amount,detail", "amount,detail=label");
  assert.equal(check(file, defaults).candidates, 0);
});

test("the capture move cannot cross a hook", () => {
  const source =
    imports +
    `declare function encode(a: string): string;
export function Tile({a}){
  function handler(){return finish(label)}
  const data=useData(a);
  const label=encode(data);
  return <div onClick={handler}/>;
}`;
  assert.equal(check(file, source).candidates, 0);
});
