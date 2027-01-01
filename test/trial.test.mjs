import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { reactMemoLintTrial } from "react-memo-lint";
import { runOverride, runOxlint, withProject } from "./oxlint.mjs";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const cart = readme.split('<a id="cart-total"></a>')[1].split("```tsx\n")[1].split("\n```")[0];
const drop = cart.replace(/(  const \[prices, setPrices\].*\n)(  const ids = .*\n)/, "$2$1");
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

test("trial checks the README cart with and without a cache, without project files", () => {
  withProject({ "CartTotal.tsx": cart, "drop.tsx": drop }, {}, (root) => {
    unlinkSync(join(root, "react-memo.config.json"));
    unlinkSync(join(root, "tsconfig.json"));
    const { diagnostics } = runOverride(root, reactMemoLintTrial());
    assert.deepEqual(diagnostics.map((d) => [d.file, d.rule]).sort(), [
      ["CartTotal.tsx", effectRule],
      ["drop.tsx", dropRule],
      ["drop.tsx", effectRule],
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
    "other.tsx": drop,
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
