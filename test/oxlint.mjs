import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { reactMemoLint } from "react-memo-lint";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));

/** A project on disk, removed after the callback. */
export function withProject(files, config, run) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "react-memo-lint-")));
  const clean = () => rmSync(root, { recursive: true, force: true });
  let result;
  try {
    const all = {
      "react-memo.config.json": JSON.stringify({ directories: ["src"], ...config }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { jsx: "react-jsx", strict: true, target: "es2022", types: [] },
        include: ["src"],
      }),
      ...Object.fromEntries(Object.entries(files).map(([name, code]) => [`src/${name}`, code])),
    };
    for (const [name, content] of Object.entries(all)) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    result = run(root);
  } catch (error) {
    clean();
    throw error;
  }
  if (result instanceof Promise) return result.finally(clean);
  clean();
  return result;
}

/** What the real Oxlint reports with the published configuration. */
export function oxlint(files, config = {}, rules = {}) {
  return withProject(files, config, (root) => {
    const { diagnostics, number_of_files } = runOxlint(root, rules);
    if (number_of_files !== Object.keys(files).length)
      throw new Error(`Oxlint read ${number_of_files} files`);
    return diagnostics;
  });
}

export function runOxlint(root, rules = {}, fix = false) {
  return runOverride(root, reactMemoLint({ root, rules }), fix);
}

export function runOverride(root, override, fix = false) {
  override.jsPlugins = [fileURLToPath(import.meta.resolve("react-memo-lint/oxlint"))];
  writeFileSync(
    join(root, ".oxlintrc.json"),
    JSON.stringify({ plugins: [], categories: { correctness: "off" }, overrides: [override] }),
  );
  const { stdout, stderr } = spawnSync(
    join(packageRoot, "node_modules/.bin/oxlint"),
    ["--format=json", ...(fix ? ["--fix"] : []), "src"],
    { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 },
  );
  if (!stdout.startsWith("{")) throw new Error(stdout + stderr);
  const { diagnostics, number_of_files } = JSON.parse(stdout);
  return {
    number_of_files,
    diagnostics: diagnostics.map(({ filename, code, severity, labels, message }) => ({
      file: basename(filename),
      rule: /^react-memo\((.*)\)$/.exec(code)?.[1],
      severity,
      line: labels[0]?.span.line,
      column: labels[0]?.span.column,
      message,
    })),
  };
}
