import type { Plugin, Environment } from "vite";

import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { classifyEvent, compileModule, eventDiagnostic } from "./compile.js";
import { createCoverage } from "./coverage.js";
import { analyze } from "./memo-lint/analyze.js";
import { loadProject, sourcePattern } from "./project.js";

/**
 * Compile with the Compiler that the lint rules checked, and fail on whatever
 * it leaves out. Calls the Compiler directly because @vitejs/plugin-react's
 * `compiler` option skips SSR transforms (Vitest) or leaves them unmemoized.
 */
export function reactCompiler({
  label = "build",
  root = process.cwd(),
  mixedEntries = false,
}: {
  /** Shown in the build output. */
  label?: string;
  /** Where to look for react-memo.config.json. Defaults to the working directory. */
  root?: string;
  /** Allow a build without React, such as a worker built on its own. */
  mixedEntries?: boolean;
} = {}): Plugin[] {
  const project = loadProject(root);
  const workspace = realpathSync(project.root);
  // A dev server may transform the same file for client and SSR.
  type State = {
    compiled: Map<string, number>;
    announced: Set<string | undefined>;
    coverage: ReturnType<typeof createCoverage>;
  };
  const environments = new Map<Environment, State>();
  function state(environment: Environment) {
    if (!environments.has(environment))
      environments.set(environment, {
        compiled: new Map(),
        announced: new Set(),
        coverage: createCoverage(project),
      });
    return environments.get(environment)!;
  }
  let building = false;
  function record(
    { compiled, announced, coverage }: State,
    filename: string,
    source: string,
    result: Awaited<ReturnType<typeof compileModule>>,
  ) {
    const { events } = result;
    compiled.delete(filename);
    const file = relative(workspace, filename);
    const diagnostics = new Set<string>();
    let success = 0;
    for (const event of events) {
      if (classifyEvent(event) === "success") {
        success++;
        continue;
      }
      const { line, column, kind, reason } = eventDiagnostic(file, event);
      diagnostics.add(`${file}:${line}:${column} [${kind}] ${reason}`);
    }
    if (!diagnostics.size) {
      const findings = analyze(filename, source, result, project, { vite: true });
      for (const finding of findings) {
        const { line, column } = finding.loc ?? { line: 1, column: 0 };
        diagnostics.add(
          `${file}:${line}:${column + 1} [react-memo/${finding.rule}] ${finding.message}`,
        );
      }
      for (const target of coverage(filename, source, events)) {
        const location = `${relative(workspace, target.file)}:${target.line}:${target.column + 1}`;
        // An opt-out can also occur on a function for which no outcome was emitted.
        diagnostics.add(
          target.optOut
            ? `${location} [react-memo/no-compiler-opt-out] ${target.name} が明示的に Compiler の対象から外されています。`
            : `${location} [Unselected] ${target.name} が Compiler の対象に選ばれていません。`,
        );
      }
    }
    if (diagnostics.size)
      throw new Error(`React Compiler rejected a transform:\n${[...diagnostics].join("\n")}`);
    if (!success) return;
    compiled.set(filename, success);
    const group = project.directories.find((dir) => file.startsWith(dir + "/"));
    if (!announced.has(group)) {
      announced.add(group);
      console.info(`[react-compiler:${label}] CompileSuccess: ${file} (${success})`);
    }
  }
  return [
    {
      name: "react-memo-compiler",
      // The Compiler needs the original source, before Vite transforms JSX.
      enforce: "pre",
      transform: {
        filter: { id: sourcePattern(project, workspace) },
        async handler(source, id) {
          const result = await compileModule(id, source);
          record(state(this.environment), id, source, result);
          return { code: result.code, map: result.map };
        },
      },
    },
    {
      name: "react-memo-compiler-report",
      config: () => ({ optimizeDeps: { include: ["react/compiler-runtime"] } }),
      configResolved(config) {
        building = config.command === "build";
      },
      buildEnd(error) {
        if (error) return;
        const { compiled } = state(this.environment);
        if (!compiled.size) {
          // With mixedEntries, a worker or a plain DOM entry may have no React at all.
          const usesReact = [...this.getModuleIds()].some((id) =>
            /(?:^|\/)react(?:-dom)?(?:\/|$)/.test(id),
          );
          if (building && (!mixedEntries || usesReact))
            this.error(`[react-compiler:${label}] No CompileSuccess events in the build`);
          return;
        }
        const success = [...compiled.values()].reduce((sum, count) => sum + count, 0);
        console.info(
          `[react-compiler:${label}] ${success} CompileSuccess in ${compiled.size} files`,
        );
      },
    },
  ];
}
