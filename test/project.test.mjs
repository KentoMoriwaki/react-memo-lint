import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { build, createServer } from "vite";
import { loadProject } from "../src/project.mjs";
import { reactCompiler } from "../src/vite.mjs";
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

function bundle(code, { ssr = false, files = {} } = {}) {
  return withProject({ "a.tsx": code, ...files }, {}, async (root) => {
    const { output } = await build({
      configFile: false,
      root,
      logLevel: "silent",
      plugins: reactCompiler({ root }),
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
      /a\.tsx:3:3 \[react-memo\/no-dropped-memoization\][^]*files → return/,
    );
  }
});

test("Vite rejects compiler failures, opt-outs and builds without any successful transform", async () => {
  await assert.rejects(
    bundle("export function A({n}: {n: {x: number}}) { n.x = 1; return <p>{n.x}</p>; }"),
    /rejected a transform:[^]*\[CompileError\]/,
  );
  await assert.rejects(
    bundle("export function A() { 'use no memo'; return <p/>; }"),
    /rejected a transform:[^]*\[CompileSkip\]/,
  );
  await assert.rejects(bundle("export const value = 1;"), /No CompileSuccess events/);
});

test("Vite catches unselected functions and suppressed rules even alongside successes", async () => {
  await assert.rejects(bundle(counter + "\n" + unselected), /a\.tsx:2:27 \[Unselected\] A/);
  await assert.rejects(
    bundle("/* oxlint-disable */\n" + counter),
    /a\.tsx:1:1 \[react-memo\/no-lint-suppression\]/,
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

test("Vite resolves JSX aliases across transformed modules", async () => {
  await assert.rejects(
    bundle(
      `import { Missing as Alias } from './other';
export function App() { return <Alias/>; }`,
      {
        files: { "other.tsx": "export function Missing() { return null; }" },
      },
    ),
    /other\.tsx:1:8 \[Unselected\] Missing/,
  );
});

test("a dev transform checks the supplied source before buildEnd and recovers after edits", async () => {
  await withProject({ "a.tsx": counter }, {}, async (root) => {
    const [plugin] = reactCompiler({ root });
    const transform = (source) => plugin.transform.handler(source, join(root, "src/a.tsx"));
    await assert.rejects(transform(unselected), /Unselected/);
    await assert.rejects(transform(dropped), /react-memo\/no-dropped-memoization/);
    assert.match((await transform(counter)).code, /react\/compiler-runtime/);
  });
});

test("JSX coverage follows edits and stays separate for each Vite environment", async () => {
  const files = {
    "app.tsx": "import { Child } from './child'; export function App() { return <Child/>; }",
    "child.tsx": "export function Child() { return null; }",
  };
  await withProject(files, {}, async (root) => {
    const [plugin] = reactCompiler({ root });
    const client = {},
      ssr = {};
    const transform = (environment, file, text = files[file]) =>
      plugin.transform.handler.call({ environment }, text, join(root, "src", file));
    await transform(client, "child.tsx");
    await transform(ssr, "app.tsx");
    await assert.rejects(transform(client, "app.tsx"), /Unselected.*Child/);
    await assert.rejects(transform(ssr, "child.tsx"), /Unselected.*Child/);
    await transform(client, "child.tsx", "\nexport function Child() { return <p/>; }");
    await transform(client, "app.tsx", counter);
    await transform(client, "child.tsx");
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
