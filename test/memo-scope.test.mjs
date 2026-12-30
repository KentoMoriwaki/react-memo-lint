import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runOxlint, withProject } from "./oxlint.mjs";
import { test } from "node:test";
import { analyzeSource } from "react-memo-lint/analysis";
import { compileSource } from "../dist/compile.js";
import { check } from "../dist/memo-scope/check.js";

const file = "scope-example.tsx";
const imports = 'import {build, finish, useData} from "lib";\n';
const wide = { "react-memo/no-wide-memo-scope": "error" };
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

test("skip mapped code for inseparable and dropped scopes during verification", () => {
  for (const source of [
    component("const extra = item.length; const result = finish(item,b,c,extra);"),
    component("const extra = useData(c); const result = finish(item,b);"),
  ]) {
    const compilation = compileSource(file, source, { memoIr: true, sourcemap: true });
    assert.equal(compilation.events[0].kind, "CompileSuccess");
    Object.defineProperty(compilation, "map", {
      get() {
        assert.fail("the source and HIR suffice to rule out edits");
      },
    });
    assert.deepEqual(check(file, source, { ...orderOnly, compilation }), {
      reports: [],
      compiles: 1,
      candidates: 0,
    });
  }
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
  // The combined fix needs both edits. Verify each omission independently.
  assert.equal(compiles, 4);
  assert.equal(check(file, source, orderOnly).reports.length, 1);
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

test("batch conversion trials and keep the outcome of each omission independent", () => {
  const prefix = imports + "declare function encode(s: string): string;\n";
  const first = `export function First({a,b,c,d}) {
    const token = encode(a);
    const item = build(b);
    const extra = build(c);
    const result = finish(token,item,d);
    return <div data-x={result} data-y={extra}/>;
  }`;
  const second = `export function Second({a,b,c}) {
    const item = build(a);
    const extra = build(c);
    const result = finish(item,b);
    const code = encode(a);
    const label = finish(code);
    return <div data-x={result} data-y={extra} data-label={label}/>;
  }`;
  const source = prefix + first + "\n" + second;
  const { reports, compiles } = check(file, source);
  // Original, combined proposal, omit both conversions, omit the first reorder.
  assert.equal(compiles, 4);
  assert.deepEqual(
    reports.map((r) => [r.name, r.conversions.length, r.moves.length]),
    [
      ["First", 1, 1],
      ["Second", 0, 1],
    ],
  );
  let fixed = source;
  for (const { fix } of reports.toReversed()) {
    const [start, end] = fix.range;
    fixed = fixed.slice(0, start) + fix.text + fixed.slice(end);
  }
  assert.deepEqual(check(file, fixed).reports, []);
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
      replacement: "const {tag: tagValue,payload}=pair(b);\n  const tag = String(tagValue);",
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
    "const {tag: labelValue,amount: amountValue,detail}=parseItem(a);\n  const label = String(labelValue);\n  const amount = Number(amountValue);",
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

test("reads through a local alias stay before a possible mutation", () => {
  const source = component(
    "const alias=item; const width=alias.length; const extra=build(c); const result=finish(item,b);",
  ).replace("data-y={extra}", "data-y={extra} data-width={width}");
  const {
    reports: [{ fix }],
  } = check(file, source);
  const fixed = source.slice(0, fix.range[0]) + fix.text + source.slice(fix.range[1]);
  assert.ok(fixed.indexOf("width=alias.length") < fixed.indexOf("result=finish(item,b)"));
  assert.ok(fixed.indexOf("result=finish(item,b)") < fixed.indexOf("extra=build(c)"));
});

test("Oxlint applies two verified fixes, preserving Unicode, comments, and CRLF", () => {
  const source = [
    "// 🎨 タイル",
    typed("string | undefined")
      .replace("const token = convert(a);", "const tokenValue = 1;\n  const token = convert(a)")
      .replace("finish(token,b)", "finish(token,b,tokenValue)"),
    "export function Card({a,b,c}) {",
    "  const item = build(a)",
    "  // 説明",
    "  const extra = build(c) // 補足",
    "  const result = finish(item,b)",
    "  return <div data-x={result} data-y={extra} />",
    "}",
  ]
    .join("\n")
    .replaceAll("\n", "\r\n");
  withProject({ [file]: source }, { manualMemoization: "forbid" }, (root) => {
    const read = () => readFileSync(join(root, "src", file), "utf8");
    const before = runOxlint(root, wide).diagnostics.filter((d) => d.rule === "no-wide-memo-scope");
    assert.equal(before.length, 2);
    assert.ok(before.every((d) => d.severity === "error" && d.message.includes("--fix")));
    assert.match(before[0].message, /宣言時のプリミティブ変換/);
    assert.match(before[1].message, /宣言の並び替え/);
    assert.match(before[0].message, /token.*2→1/);
    assert.match(before[1].message, /item.*3→2/);
    assert.deepEqual(runOxlint(root, {}, true).diagnostics, []);
    assert.equal(read(), source);
    runOxlint(root, wide, true);
    const fixed = read();
    assert.equal(
      fixed,
      source
        .replace(
          "const token = convert(a)",
          "const tokenValue2 = convert(a);\r\n  const token = tokenValue2 === undefined ? undefined : String(tokenValue2);",
        )
        .replace(
          "// 説明\r\n  const extra = build(c) // 補足\r\n  const result = finish(item,b)",
          "const result = finish(item,b);\r\n  // 説明\r\n  const extra = build(c); // 補足",
        ),
    );
    assert.deepEqual(runOxlint(root, wide).diagnostics, []);
    runOxlint(root, wide, true);
    assert.equal(read(), fixed);
  });
});

test("the step 5 hint defers to warnings and earlier errors in the same function", () => {
  const source =
    imports +
    `import {useEffect} from "react";
export function Card({a,b,c}) {
  const data = useData();
  const value = build(b);
  useEffect(() => log(value), [value]);
  const item = build(a);
  const extra = build(c);
  const result = finish(item,b);
  return <div data-x={result} data-y={extra} data-z={data}>{data.map(i => <Row item={{i}} />)}</div>;
}`;
  withProject({ [file]: source }, { manualMemoization: "forbid" }, (root) => {
    const lint = () => runOxlint(root, wide).diagnostics;
    const steps = (reports) => reports.map((r) => r.message.match(/\[手順 ([\d.]+)\]/)?.[1]).sort();
    const reports = lint();
    assert.deepEqual(steps(reports), ["1.4", "4.2", "4.3", "5"]);
    assert.equal(reports.find((r) => r.rule === "require-hook-contract").severity, "warning");
    const scope = reports.find((r) => r.rule === "no-wide-memo-scope");
    assert.match(scope.message, /警告.*第 1〜4 段が 0 件.*第 5 段.*--fix.*まとめて/);
    assert.match(scope.message, /再検査.*第 1〜4 段.*増えたら.*戻して/);
    assert.ok(
      scope.message.endsWith(
        "[手順 5] 修正前に読む → node_modules/react-memo-lint/docs/memo-lint.md#no-wide-memo-scope",
      ),
    );

    writeFileSync(
      join(root, "react-memo.config.json"),
      JSON.stringify({
        directories: ["src"],
        manualMemoization: "forbid",
        contracts: { "lib#useData": { returns: "stable" } },
      }),
    );
    assert.deepEqual(steps(lint()), ["4.2", "4.3", "5"]);
    writeFileSync(
      join(root, "src", file),
      source
        .replace("item={{i}}", "item={i}")
        .replace("const value = build(b);", "")
        .replace("log(value), [value]", "log(build(b)), [b]"),
    );
    assert.deepEqual(steps(lint()), ["5"]);
    runOxlint(root, wide, true);
    assert.deepEqual(lint(), []);
  });
});

test("Oxlint skips failed and dropped functions even when their rules are off", () => {
  const good = component("const extra = build(c); const result = finish(item,b);").slice(
    imports.length,
  );
  const dropped = good
    .replace("Card", "Dropped")
    .replace("const item", "const files = build(a); const [placed] = useState(0); const item")
    .replace("data-y={extra}", "data-y={extra} data-files={finish(files,placed)}");
  const failed = good.replace("Card", "Failed").replace("const item", "a.x=1; const item");
  const prefix = imports + 'import {useState} from "react";\n' + dropped + "\n" + failed + "\n";
  withProject({ [file]: prefix + good }, { manualMemoization: "forbid" }, (root) => {
    const { diagnostics } = runOxlint(root, wide);
    assert.ok(diagnostics.some((d) => d.rule === "no-dropped-memoization"));
    assert.ok(diagnostics.some((d) => d.rule === "no-bailout"));
    const scopes = diagnostics.filter((d) => d.rule === "no-wide-memo-scope");
    assert.equal(scopes.length, 1);
    assert.match(scopes[0].message, /Card/);
    runOxlint(
      root,
      { ...wide, "react-memo/no-dropped-memoization": "off", "react-memo/no-bailout": "off" },
      true,
    );
    const fixed = readFileSync(join(root, "src", file), "utf8");
    assert.ok(fixed.startsWith(prefix));
    assert.match(
      fixed.slice(prefix.length),
      /const result = finish\(item,b\); const extra = build\(c\);/,
    );
  });
});

test("a useful reorder does not justify an unrelated conversion", () => {
  const source = component(
    "const extra=build(c); const result=finish(item,b); const code=encode(a); const label=finish(code);",
  )
    .replace("export function", "declare function encode(a:string): string;\nexport function")
    .replace("data-y={extra}", "data-y={extra} data-label={label}");
  const {
    reports: [report],
  } = check(file, source);
  assert.deepEqual(report.conversions, []);
  assert.equal(report.moves.length, 1);
});

test("an increment inside an argument cannot overtake a read", () => {
  const source = component("const before=n; const extra=build(c); const result=finish(item,b,n++);")
    .replace("const item", "let n=0; const item")
    .replace("data-y={extra}", "data-y={extra} data-before={before}");
  const {
    reports: [{ fix }],
  } = check(file, source);
  const fixed = source.slice(0, fix.range[0]) + fix.text + source.slice(fix.range[1]);
  assert.match(fixed, /const before=n;[\s\S]+finish\(item,b,n\+\+\)/);
});

test("restore unrelated reads inside a permutation and discard a separate swap", () => {
  const body = `export function Row({a,p,q,r}){
  const item = build(a);
  const x = p?.a;
  const y = q?.a;
  const z = r?.a;
  const extra = build(y);
  const result = finish(item,z,y,x);
  return <div data-x={result} data-y={extra}/>;
}`;
  const source = imports + body;
  const {
    reports: [report],
    compiles,
  } = check(file, source);
  // The graph orders the reads z, y, x and swaps extra with result.
  // Moving just item past x and y gives extra the same narrower guard.
  assert.deepEqual(report.changes, [
    { line: 7, name: "extra", before: 4, after: 1, removed: ["a", "p", "r"] },
  ]);
  const {
    range: [start, end],
    text,
  } = report.fix;
  const fixed = source.slice(0, start) + text + source.slice(end);
  assert.equal(
    fixed,
    source
      .replace("  const item = build(a);\n", "")
      .replace("  const z", "  const item = build(a);\n  const z"),
  );
  assert.deepEqual(check(file, fixed).reports, []);

  // The two functions should share each verification round.
  const both = check(file, source + "\n" + body.replace("Row", "OtherRow"));
  assert.deepEqual(
    both.reports.map((r) => r.fix.text),
    [text, text],
  );
  assert.equal(both.compiles, compiles);
});

test("drop the entire reorder if the conversion alone preserves every gain", () => {
  const source =
    imports +
    `declare function encode(input:string): string;
export function Demo({a,b,c,d}){
  const item=build(a);
  const extra=build(a);
  const result=finish(item,b);
  const label=encode(c);
  const shown=finish(label,d);
  return <div data-x={result} data-y={extra} data-z={shown}/>;
}`;
  const {
    reports: [report],
  } = check(file, source);
  assert.deepEqual(report.moves, []);
  assert.equal(report.conversions.length, 1);
  const [start, end] = report.fix.range;
  assert.equal(source.slice(start, end), "const label=encode(c);");
  assert.deepEqual(report.changes, [
    { line: 7, name: "label", before: 2, after: 1, removed: ["d"] },
  ]);
});

test("retain both swaps when undoing either would lose one of the gains", () => {
  const source =
    imports +
    `export function Cards({a,b,c,d,e,f}) {
  const item=build(a);
  const extra=build(c);
  const result=finish(item,b);
  const second=build(d);
  const spare=build(f);
  const label=finish(second,e);
  return <div a={result} b={extra} c={label} d={spare} />;
}`;
  const {
    reports: [report],
  } = check(file, source);
  assert.deepEqual(
    report.moves.map((m) => m.after),
    [
      ["L5 result", "L4 extra"],
      ["L8 label", "L7 spare"],
    ],
  );
  assert.deepEqual(
    report.changes.map((c) => c.name),
    ["item", "result", "second", "label"],
  );
});
