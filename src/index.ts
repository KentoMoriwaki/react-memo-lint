import { declarationExtensions, loadProject, sourceExtensions } from "./project.js";
import plugin from "./oxlint.js";

export type Severity = "off" | "warn" | "error";

// Leave opt-in checks and rules for maintaining manual memos out of the preset.
const optional = [
  "capitalized-calls",
  "exhaustive-effect-dependencies",
  "hooks",
  "memo-dependencies",
  "no-deriving-state-in-effects",
  "no-merged-primitive-memoization",
  "preserve-manual-memoization",
  "syntax",
  "use-memo",
  "void-use-memo",
];

/** An Oxlint override that runs the preset on the project's directories. */
export function reactMemoLint({
  root = process.cwd(),
  rules = {},
}: {
  /** Where to look for react-memo.config.json. Defaults to the working directory. */
  root?: string;
  /** Changes to the default severities, such as `{ "react-memo/no-unstable-jsx-map-props": "off" }`. */
  rules?: Record<string, Severity>;
} = {}): {
  files: string[];
  excludeFiles: string[];
  jsPlugins: string[];
  rules: Record<string, Severity>;
} {
  const { directories } = loadProject(root);
  return {
    files: directories.map((dir) => `${dir}/**/*.{${sourceExtensions.join(",")}}`),
    excludeFiles: declarationExtensions.map((ext) => `**/*.d.${ext}`),
    jsPlugins: ["react-memo-lint/oxlint"],
    rules: {
      ...Object.fromEntries<Severity>(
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
