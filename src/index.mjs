import { declarationExtensions, loadProject, sourceExtensions } from "./project.mjs";
import plugin from "./oxlint.mjs";

// Leave opt-in checks and rules for maintaining manual memos out of the preset.
const optional = [
  "capitalized-calls",
  "exhaustive-effect-dependencies",
  "hooks",
  "memo-dependencies",
  "no-deriving-state-in-effects",
  "preserve-manual-memoization",
  "syntax",
  "use-memo",
  "void-use-memo",
];

/** An Oxlint override that runs the preset on the project's directories. */
export function reactMemoLint({ root = process.cwd(), rules = {} } = {}) {
  const { directories } = loadProject(root);
  return {
    files: directories.map((dir) => `${dir}/**/*.{${sourceExtensions.join(",")}}`),
    excludeFiles: declarationExtensions.map((ext) => `**/*.d.${ext}`),
    jsPlugins: ["react-memo-lint/oxlint"],
    rules: {
      ...Object.fromEntries(
        Object.keys(plugin.rules)
          .filter((name) => !optional.includes(name))
          // Only missing library contracts are advisory.
          .map((name) => [
            `react-memo/${name}`,
            name === "require-hook-contract" ? "warn" : "error",
          ]),
      ),
      ...rules,
    },
  };
}
