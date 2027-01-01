import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { reactMemoLintTrial } from "react-memo-lint";
import { runOverride, runOxlint, withProject } from "./oxlint.mjs";

const state = "const [prices, setPrices] = useState<Record<number, number>>({});";
const ids = "const ids = items.map(item => item.id);";
const panel = `import { useState, useEffect } from "react";
export function Panel({ items, load }: {
  items: { id: number }[];
  load: (ids: number[]) => Promise<Record<number, number>>;
}) {
  ${state}
  ${ids}
  const total = ids.reduce((sum, id) => sum + (prices[id] ?? 0), 0);
  useEffect(() => { load(ids).then(setPrices); }, [ids, load]);
  return total;
}`;
const drop = panel.replace(`${state}\n  ${ids}`, `${ids}\n  ${state}`);
const effectRule = "no-effect-derived-dependencies";
const dropRule = "no-dropped-memoization";

test("trial enables exactly two rules and excludes declarations", () => {
  const { rules, excludeFiles } = reactMemoLintTrial();
  assert.deepEqual(
    Object.keys(rules).sort(),
    [dropRule, effectRule].map((name) => "react-memo/" + name),
  );
  assert.deepEqual(excludeFiles, ["**/*.d.ts", "**/*.d.mts", "**/*.d.cts"]);
});

test("trial warns on the Effect even with a cache, without project files", () => {
  withProject({ "wide.tsx": panel, "drop.ts": drop }, {}, (root) => {
    unlinkSync(join(root, "react-memo.config.json"));
    unlinkSync(join(root, "tsconfig.json"));
    const { diagnostics } = runOverride(root, reactMemoLintTrial());
    assert.deepEqual(diagnostics.map((d) => [d.file, d.rule]).sort(), [
      ["drop.ts", dropRule],
      ["drop.ts", effectRule],
      ["wide.tsx", effectRule],
    ]);
    for (const diagnostic of diagnostics) {
      assert.equal(diagnostic.severity, "warning");
      assert.doesNotMatch(diagnostic.message, /--fix|自動修正|手順|{{/);
      if (diagnostic.rule === dropRule) assert.match(diagnostic.message, /同梱.*ids/);
    }
  });
});

test("trial never applies either fix, even with a full project and --fix", () => {
  const files = {
    "feature/drop.tsx": `import { useState } from "react";
import { make, calc } from "./lib";
export function View({ a }) {
  const key = make(a);
  const [b] = useState(0);
  return calc(key, b);
}`,
    "feature/effect.tsx": `import { useEffect } from "react";
export function View({ id, connect }) {
  const options = { id };
  useEffect(() => connect(options), [options, connect]);
  return null;
}`,
    "other.ts": drop,
  };
  withProject(files, {}, (root) => {
    const trial = () => reactMemoLintTrial({ directories: ["src/feature"] });
    const before = runOverride(root, trial()).diagnostics;
    assert.deepEqual(before.map((d) => d.file).sort(), ["drop.tsx", "effect.tsx"]);
    assert.ok(before.every((d) => d.severity === "warning" && !/--fix|自動修正/.test(d.message)));
    const after = runOverride(root, trial(), true).diagnostics;
    assert.deepEqual(
      after.toSorted((a, b) => a.file.localeCompare(b.file)),
      before.toSorted((a, b) => a.file.localeCompare(b.file)),
    );
    const read = (file) => readFileSync(join(root, "src", file), "utf8");
    for (const [file, text] of Object.entries(files)) assert.equal(read(file), text);
    runOxlint(root, {}, true);
    for (const file of ["feature/drop.tsx", "feature/effect.tsx"])
      assert.notEqual(read(file), files[file]);
  });
});
