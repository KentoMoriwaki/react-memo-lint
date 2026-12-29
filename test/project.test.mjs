import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Program } from "typescript/sync";
import { build, createServer } from "vite";
import { checkCoverage } from "../dist/coverage.js";
import { compileSource } from "../dist/compile.js";
import { loadProject, sourcePattern } from "../dist/project.js";
import { reactCompiler } from "react-memo-lint/vite";
import { oxlint, withProject } from "./oxlint.mjs";

const counter = "export function Counter({n}: {n: number}) { return <p>{n}</p>; }";
const dropped = `import { useState } from "react";
export function useCanvas(entries: string[]) {
  const files = canvasFiles(entries);
  const [placed] = useState(0);
  return { files, rects: layoutCards(files, placed) };
}`;
const unselected = "export const views = { a: function A() { return <p/>; } };";

test("a misspelled config fails instead of checking nothing", () => {
  for (const config of [{ contract: {} }, { directories: [] }])
    withProject({}, config, (root) => assert.throws(() => loadProject(root)));
});

function bundle(code, { ssr = false, files = {}, plugins = [] } = {}) {
  return withProject({ "a.tsx": code, ...files }, {}, async (root) => {
    const { output } = await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: [...plugins, ...reactCompiler({ root })],
      build: {
        write: false,
        minify: false,
        ...(ssr
          ? { ssr: join(root, "src/a.tsx") }
          : { lib: { entry: join(root, "src/a.tsx"), formats: ["es"] } }),
        rolldownOptions: { external: /^react/ },
      },
    }).then((result) => [result].flat()[0]);
    return output.map((item) => item.code).join("\n");
  });
}

test("Vite checks actual client and SSR transforms, including dropped memoization", async () => {
  for (const ssr of [false, true]) {
    assert.match(
      await bundle(counter, { ssr, files: { "unused.tsx": unselected } }),
      /react\/compiler-runtime/,
    );
    await assert.rejects(
      bundle(dropped, { ssr }),
      /a\.tsx:3:3 \[react-memo\/no-dropped-memoization\][^]*files → return[^]*\[手順 3\].*selective-memo\.md/,
    );
  }
});

test("Vite rejects compiler failures, opt-outs and builds without any successful transform", async () => {
  await assert.rejects(
    bundle("export function A({n}: {n: {x: number}}) { n.x = 1; return <p>{n.x}</p>; }"),
    /rejected a transform:[^]*\[CompileError\][^]*\[手順 2\.1\]/,
  );
  await assert.rejects(
    bundle("export function A() { 'use no memo'; return <p/>; }"),
    /rejected a transform:[^]*\[CompileSkip\][^]*\[手順 1\.3\]/,
  );
  await assert.rejects(bundle("export const value = 1;"), /No CompileSuccess events/);
});

test("Vite catches unselected functions and suppressed rules even alongside successes", async () => {
  await assert.rejects(
    bundle(counter + "\n" + unselected),
    /a\.tsx:2:27 \[Unselected\] A[^]*\[手順 2\.2\]/,
  );
  await assert.rejects(
    bundle("/* oxlint-disable */\n" + counter),
    /a\.tsx:1:1 \[react-memo\/no-lint-suppression\][^]*\[手順 1\.1\]/,
  );
  await assert.rejects(
    bundle("/* eslint-disable react-memo/require-compilation */\n" + counter),
    /react-memo\/no-lint-suppression/,
  );
  await bundle('const text = "/* oxlint-disable */";\n' + counter);
});

test("Oxlint and Vite compare typed function bindings with the actual Compiler outcomes", async () => {
  const code = `export const useData = (() => ({})) satisfies () => object;
export const useAlias = (() => useOther()) as () => unknown;
export const useEmpty = (() => ({}))!;
export const Card = ((() => <p />) as () => unknown) satisfies Function;
export const useNamed = (function helper() { return {}; }) satisfies Function;
export const useItem = (<T,>(x: T) => ({x}))<number>;
export const useGood: () => unknown = () => useOther();
export const useForced = (() => { "use memo"; return {}; }) satisfies () => object;
export const ordinary = (() => ({})) satisfies () => object;
export const Heading = (() => <h1/>);
declare function useOther(): unknown;`;
  const missing = ["useData", "useAlias", "useEmpty", "Card", "useNamed", "useItem"];
  const reports = oxlint({ "a.tsx": code })
    .filter((r) => r.rule === "require-compilation")
    .sort((a, b) => a.line - b.line);
  assert.deepEqual(
    reports.map((r) => r.line),
    [1, 2, 3, 4, 5, 6],
  );
  for (const [i, name] of missing.entries()) assert.ok(reports[i].message.includes(name));
  await assert.rejects(bundle(code), (error) => {
    const names = Array.from(error.message.matchAll(/\[Unselected\] (\w+)/g), (match) => match[1]);
    assert.deepEqual(names, missing);
    return true;
  });
});

test("both checks find hooks and components independently of what the Compiler selected", async () => {
  const code = `export const hooks = { useData: () => ({}), useList() { return []; } };
export const views = { Loading: () => <p/>, Empty: () => null };
export function outer() { function useNested() { return {}; } return useNested; }
function read() { return {}; }
export const useAlias = read;
export const Observed = observer(() => <div/>);
export const useFactory = () => () => { "use memo"; return {}; };
export function App() { return <><views.Empty/><views.Empty/></>; }
export function useView() { return <p/>; }
export function useZero() { return useExternal(); }
export function useExplicit() { "use memo"; return {}; }
export const ordinary = () => ({});
declare function useExternal(): unknown;`;
  const missing = [
    "useData",
    "useList",
    "Loading",
    "Empty",
    "useNested",
    "useAlias",
    "Observed",
    "useFactory",
  ];
  const reports = oxlint({ "a.tsx": code }).filter((r) => r.rule === "require-compilation");
  assert.deepEqual(
    reports.map((r) => r.message.match(/`([^`]+)`/)?.[1]).sort(),
    [...missing].sort(),
  );
  await assert.rejects(bundle(code), (error) => {
    const names = Array.from(error.message.matchAll(/\[Unselected\] (\w+)/g), (match) => match[1]);
    assert.deepEqual(names.sort(), [...missing].sort());
    return true;
  });
});

test("unselected, rejected, explicitly excluded and zero-slot functions stay distinct", async () => {
  const code = `export function useData() { return {}; }
export function useBail(obj) { obj.x = 1; return <p>{obj.x}</p>; }
export function useOff() { "use no memo"; return {}; }
export function useSkip() { "use no memo"; return <div/>; }
export function useZero() { return useOther(); }
export function useView() { return <div/>; }
export const useTwice = useData;`;
  const { events } = compileSource("a.tsx", code, { memoIr: true });
  assert.deepEqual(
    events.map((e) => [e.fnLoc.start.line, e.kind]),
    [
      [2, "CompileError"],
      [4, "CompileSkip"],
      [5, "CompileSuccess"],
      [6, "CompileSuccess"],
    ],
  );
  assert.equal(events[2].memoSlots, 0);
  const reports = oxlint({ "a.tsx": code }).filter((r) =>
    ["require-compilation", "no-bailout", "no-compiler-opt-out"].includes(r.rule),
  );
  assert.deepEqual(reports.map((r) => [r.line, r.rule]).sort(), [
    [1, "require-compilation"],
    [2, "no-bailout"],
    [3, "no-compiler-opt-out"],
    [4, "no-compiler-opt-out"],
  ]);
  await assert.rejects(
    bundle(counter + '\nexport function useOff() { "use no memo"; return {}; }'),
    /\[react-memo\/no-compiler-opt-out\] useOff/,
  );
});

test("a successful inner function cannot satisfy the outer hook's selection check", async () => {
  const code = 'export const useFactory = () => () => { "use memo"; return {}; };';
  await assert.rejects(bundle(code), /a\.tsx:1:27 \[Unselected\] useFactory/);
});

test("Vite resolves JSX aliases across transformed modules", async () => {
  await assert.rejects(
    bundle(
      `import { missing as Alias } from './other';
export function App() { return <Alias/>; }`,
      {
        files: { "other.tsx": "export function missing() { return null; }" },
      },
    ),
    /other\.tsx:1:8 \[Unselected\] Alias/,
  );
});

test("Vite checks an imported hook alias at its implementation", async () => {
  await assert.rejects(
    bundle(
      `import { read as useInfo } from './other';
export function App() { return <p>{useInfo()}</p>; }`,
      { files: { "other.tsx": "export function read() { return 0; }" } },
    ),
    /other\.tsx:1:8 \[Unselected\] useInfo/,
  );
});

test("dev skips TypeScript coverage, still checks memoization and recovers after edits", async () => {
  await withProject({ "a.tsx": counter }, { tsconfig: "missing.json" }, async (root) => {
    const [plugin, report] = reactCompiler({ root });
    report.configResolved({ command: "serve" });
    const transform = (source) => plugin.transform.handler(source, join(root, "src/a.tsx"));
    await transform(unselected);
    await assert.rejects(transform(dropped), /react-memo\/no-dropped-memoization/);
    assert.match((await transform(counter)).code, /react\/compiler-runtime/);
    await report.buildEnd();
  });
});

test("buildEnd checks the supplied sources in either order, separately per environment", async () => {
  const files = {
    "app.tsx":
      "import { child as Child } from './child'; export function App() { return <Child/>; }",
    "child.tsx": "export function child() { return null; }",
  };
  await withProject(files, {}, async (root) => {
    const [plugin, report] = reactCompiler({ root });
    report.configResolved({ command: "build" });
    const client = {},
      ssr = {};
    const transform = (environment, file, text = files[file]) =>
      plugin.transform.handler.call({ environment }, text, join(root, "src", file));
    const finish = (environment) => report.buildEnd.call({ environment, error: assert.fail });

    await transform(client, "child.tsx", "\n" + files["child.tsx"]);
    await transform(ssr, "app.tsx");
    await transform(client, "app.tsx");
    await transform(ssr, "child.tsx", "\n\n" + files["child.tsx"]);
    await assert.rejects(finish(client), /child\.tsx:2:8 \[Unselected\] Child/);
    await assert.rejects(finish(ssr), /child\.tsx:3:8 \[Unselected\] Child/);
  });
});

test("watch builds recheck cached modules until they leave the build", async () => {
  await withProject({ "a.tsx": counter, "other.tsx": unselected }, {}, async (root) => {
    const [plugin, report] = reactCompiler({ root });
    report.configResolved({ command: "build" });
    const entry = join(root, "src/a.tsx");
    const other = join(root, "src/other.tsx");
    const active = new Set([entry, other]);
    const context = {
      environment: {},
      meta: { watchMode: true },
      getModuleIds: () => active.keys(),
      error: assert.fail,
    };
    await plugin.transform.handler.call(context, counter, entry);
    await plugin.transform.handler.call(context, unselected, other);
    await assert.rejects(report.buildEnd.call(context), /Unselected/);
    await assert.rejects(report.buildEnd.call(context), /Unselected/);
    active.delete(other);
    await report.buildEnd.call(context);
  });
});

test("a build creates one Program for a tsconfig even when an earlier plugin edits every component", async (t) => {
  const names = Array.from({ length: 16 }, (_, i) => "Part" + i);
  const files = Object.fromEntries(
    names.map((name) => [name + ".tsx", counter.replace("Counter", name)]),
  );
  const projects = t.mock.method(Program.prototype, "getProject");
  const code = await bundle(
    names.map((name) => `export { ${name} } from "./${name}";`).join("\n"),
    {
      files,
      plugins: [
        {
          name: "docgen",
          enforce: "pre",
          transform(source, id) {
            const name = id.match(/\/(Part\d+)\.tsx$/)?.[1];
            if (name) return `\n${source}\n${name}.__docgenInfo = {};`;
          },
        },
      ],
    },
  );
  assert.equal(code.match(/__docgenInfo/g)?.length, names.length);
  assert.equal(new Set(projects.mock.calls.map((call) => call.this)).size, 1);
});

test("build coverage shares transformed sources across tsconfigs and resolves aliases", () => {
  const files = {
    "app.tsx":
      'import { child as Child } from "./child"; export function App() { return <Child/>; }',
    "child.tsx": "export function child() { return null; }",
    "app.json": JSON.stringify({
      compilerOptions: { jsx: "preserve", types: [] },
      files: ["app.tsx"],
    }),
    "child.json": JSON.stringify({
      compilerOptions: { jsx: "preserve", types: [] },
      files: ["child.tsx"],
    }),
  };
  withProject(files, { tsconfig: ["src/app.json", "src/child.json"] }, (root) => {
    const app = join(root, "src/app.tsx");
    const child = join(root, "src/child.tsx");
    const inputs = new Map([
      [app, { source: files["app.tsx"], locations: compileSource(app, files["app.tsx"]).events }],
      [child, { source: "// 編集中 📝\n" + files["child.tsx"], locations: [] }],
    ]);
    assert.deepEqual(checkCoverage(loadProject(root), inputs), [
      { file: child, name: "Child", line: 2, column: 7, optOut: false },
    ]);
  });
});

test("the dev server rejects dropped memoization in client and SSR requests", async () => {
  await withProject({ "bad.ts": dropped }, {}, async (root) => {
    const server = await createServer({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: reactCompiler({ root }),
      server: { middlewareMode: true, hmr: false },
      optimizeDeps: { noDiscovery: true },
    });
    try {
      for (const env of ["client", "ssr"]) {
        await assert.rejects(
          server.environments[env].transformRequest("/src/bad.ts"),
          /react-memo\/no-dropped-memoization/,
        );
      }
    } finally {
      await server.close();
    }
  });
});

test("both checks follow every implementation in conditional and fallback bindings", async () => {
  const code = `declare const preview: boolean;
declare const fallback: (() => unknown) | null;
const View = preview ? () => <p/> : () => <div/>;
const useData = fallback ?? (() => ({}));
const useChoice = preview ? (() => useOther()) : (() => ({}));
const good = () => { "use memo"; return {}; };
const bad = () => ({});
export const useAlias = preview ? good : (bad satisfies Function);
export function App() { useData(); useChoice(); return <View/>; }
const ordinary = preview ? () => ({}) : () => ({});
declare function useOther(): unknown;`;
  const reports = oxlint({ "a.tsx": code }).filter((m) => m.rule === "require-compilation");
  const missing = [
    [3, "View"],
    [3, "View"],
    [4, "useData"],
    [5, "useChoice"],
    [5, "useChoice"],
    [7, "useAlias"],
  ];
  assert.deepEqual(reports.map((m) => [m.line, m.message.match(/`(\w+)`/)?.[1]]).sort(), missing);
  await assert.rejects(bundle(code), (error) => {
    const rejected = Array.from(
      error.message.matchAll(/a\.tsx:(\d+):\d+ \[Unselected\] (\w+)/g),
      (m) => [Number(m[1]), m[2]],
    );
    assert.deepEqual(rejected.sort(), missing);
    return true;
  });
});

test("Oxlint and Vite check mts and cts modules alongside a compiled component", async () => {
  for (const ext of ["mts", "cts"]) {
    const name = "data." + ext;
    const app = `import {useData} from "./${name}";
export function App(){ const data = useData(); return <p>{data.a}</p>; }`;
    const files = { [name]: "export function useData(){ return {a:1}; }" };
    assert.deepEqual(
      oxlint(files).map((m) => m.rule),
      ["require-compilation"],
    );
    await assert.rejects(
      bundle(app, { files }),
      new RegExp("data\\." + ext + ":1:8 \\[Unselected\\] useData"),
    );
    files[name] = 'export function useData(){ "use memo"; return {a:1}; }';
    assert.deepEqual(oxlint(files), []);
    const code = await bundle(app, { files });
    assert.match(code, /from "react\/compiler-runtime"/);
    assert.doesNotMatch(code, /typeof require/);
  }
});

test("a CommonJS cts file keeps its CommonJS runtime reference", () => {
  const { code, events } = compileSource(
    "data.cts",
    'function useData(n) { "use memo"; return {n}; } module.exports = {useData};',
  );
  assert.equal(events[0].kind, "CompileSuccess");
  assert.match(code, /require\("react\/compiler-runtime"\)/);
  assert.match(code, /module\.exports/);
});

test("the preset and the Vite transform skip declarations in all module formats", () => {
  const files = Object.fromEntries(
    ["ts", "mts", "cts"].map((ext) => [
      `types.d.${ext}`,
      "export declare function useData(): unknown;",
    ]),
  );
  const pattern = sourcePattern({ directories: ["src"] }, "/project");
  for (const name of Object.keys(files)) assert.ok(!pattern.test("/project/src/" + name));
  assert.deepEqual(oxlint(files), []);
});

test("project validation identifies invalid hook contracts down to the field", () => {
  for (const [contract, field] of [
    [{ returns: "unstabel" }, /returns.*unstable/],
    [{ return: "stable" }, /return/],
    [{ returns: "unstable", props: { items: { returns: "wrong" } } }, /props.*items.*returns/],
    [{ returns: "args" }, /args/],
    [{ returns: "args", args: [-1] }, /args/],
    [{ returns: "unstable", props: [] }, /props/],
  ]) {
    withProject({}, { contracts: { "ui#useItems": contract } }, (root) => {
      assert.throws(
        () => loadProject(root),
        (error) => {
          assert.match(error.message, /react-memo\.config\.json.*contracts.*ui#useItems/);
          assert.match(error.message, field);
          return true;
        },
      );
    });
  }
  withProject({}, { contracts: { "ui#useItems": { returns: "args", args: [0, 2] } } }, (root) => {
    assert.deepEqual(loadProject(root).contracts["ui#useItems"].args, [0, 2]);
  });
});

test("JSX across files resolves both alternatives of a logical expression", async () => {
  const app = 'import {view as View} from "./other"; export function App(){return <View/>;}';
  const files = {
    "other.tsx": `declare const flag: boolean;
export const view = (flag && (() => <p/>)) || (() => <span/>);`,
  };
  await assert.rejects(bundle(app, { files }), (error) => {
    assert.equal(
      error.message.match(/other\.tsx:2:\d+ \[Unselected\] View/g)?.length,
      2,
      error.message,
    );
    return true;
  });
});
