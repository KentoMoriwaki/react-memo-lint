import { declarationExtensions, loadProject, sourceExtensions } from "./project.js";
import plugin from "./oxlint.js";
import { reportOnly } from "./repair.js";

export type Severity = "off" | "warn" | "error";

const selective = [
  "memo-dependencies",
  "preserve-manual-memoization",
  "use-memo",
  "no-redundant-memoization",
];
const optional = [
  "no-wide-memo-scope",
  "capitalized-calls",
  "exhaustive-effect-dependencies",
  "hooks",
  "no-deriving-state-in-effects",
  "syntax",
  "void-use-memo",
];

function sources(directories: string[]) {
  return {
    files: directories.map((dir) => `${dir}/**/*.{${sourceExtensions.join(",")}}`),
    excludeFiles: declarationExtensions.map((ext) => `**/*.d.${ext}`),
    jsPlugins: ["react-memo-lint/oxlint"],
  };
}

/** Two warning-only rules for an existing build. Runs without project config and never autofixes. */
export function reactMemoLintTrial({ directories = ["src"] }: { directories?: string[] } = {}) {
  return {
    ...sources(directories),
    rules: {
      "react-memo/no-dropped-memoization": ["warn", reportOnly],
      "react-memo/no-effect-derived-dependencies": ["warn", reportOnly],
    } satisfies Record<string, ["warn", typeof reportOnly]>,
  };
}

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
  const { directories, manualMemoization } = loadProject(root);
  const excluded = new Set([...optional, ...(manualMemoization === "selective" ? [] : selective)]);
  return {
    ...sources(directories),
    rules: {
      ...Object.fromEntries<Severity>(
        Object.keys(plugin.rules)
          .filter((name) => !excluded.has(name))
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
