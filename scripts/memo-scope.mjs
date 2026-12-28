// Read-only experiment. Keep it out of the lint and build paths.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { check } from "./memo-scope/check.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { "order-only": { type: "boolean" } },
});
if (!positionals.length) {
  console.error("Usage: node scripts/memo-scope.mjs [--order-only] <file or directory> ...");
  process.exitCode = 1;
}

function* files(path) {
  if (!statSync(path).isDirectory()) {
    yield path;
    return;
  }
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) {
      if (
        ![
          "node_modules",
          ".git",
          ".next",
          "dist",
          "test",
          "tests",
          "e2e",
          "stories",
          "test-results",
          "strict",
        ].includes(entry.name)
      )
        yield* files(child);
    } else if (
      entry.isFile() &&
      /\.tsx?$/.test(entry.name) &&
      !/\.d\.ts$|\.(test|spec|stories)\./.test(entry.name)
    )
      yield child;
  }
}

const start = performance.now();
const total = { files: 0, errors: 0, functions: 0, candidates: 0, compiles: 0, reports: 0 };
for (const root of positionals) {
  for (const file of files(resolve(root))) {
    total.files++;
    try {
      const result = check(file, readFileSync(file, "utf8"), { orderOnly: values["order-only"] });
      total.functions += result.functions;
      total.candidates += result.candidates;
      total.compiles += result.compiles;
      total.reports += result.reports.length;
      for (const report of result.reports) console.log(JSON.stringify({ file, ...report }));
    } catch (error) {
      total.errors++;
      console.error(file, error.message);
      process.exitCode = 1;
    }
  }
}
if (positionals.length)
  console.error(JSON.stringify({ ...total, ms: Math.round(performance.now() - start) }));
