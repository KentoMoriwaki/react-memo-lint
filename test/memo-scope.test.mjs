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

test("combine a primitive cut and a move in one verified order", () => {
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
  assert.equal(compiles, 2);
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
