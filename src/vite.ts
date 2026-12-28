import type { Plugin, Environment } from "vite";

import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { classifyEvent, compileModule, eventDiagnostic } from "./compile.js";
import type { BuildInput } from "./coverage.js";
import { analyze } from "./memo-lint/analyze.js";
import { withRepair } from "./repair.js";
import { loadProject, sourcePattern } from "./project.js";

/**
 * Compile with the Compiler that the lint rules checked. Builds also check
 * for unselected functions. Calls the Compiler directly because @vitejs/plugin-react's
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
    inputs: Map<string, BuildInput>;
  };
  const environments = new Map<Environment, State>();
  function state(environment: Environment) {
    if (!environments.has(environment))
      environments.set(environment, {
        compiled: new Map(),
        announced: new Set(),
        inputs: new Map(),
      });
    return environments.get(environment)!;
  }
  let building = false;
  function record(
    { compiled, announced, inputs }: State,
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
      const message = `${file}:${line}:${column} [${kind}] ${reason}`;
      diagnostics.add(
        kind === "TransformError"
          ? message
          : kind === "CompileSkip"
            ? withRepair(
                "no-compiler-opt-out",
                message + "\nopt-out のディレクティブを削除してください。",
              )
            : withRepair("no-bailout", message + "\n同じ関数の Oxlint の診断を確認してください。"),
      );
    }
    if (!diagnostics.size) {
      const findings = analyze(filename, source, result, project, { vite: true });
      for (const finding of findings) {
        const { line, column } = finding.loc ?? { line: 1, column: 0 };
        diagnostics.add(
          `${file}:${line}:${column + 1} [react-memo/${finding.rule}] ${finding.message}`,
        );
      }
    }
    if (diagnostics.size)
      throw new Error(`React Compiler rejected a transform:\n${[...diagnostics].join("\n")}`);
    // Keep only the positions, never the Compiler's IR, until buildEnd.
    if (building)
      inputs.set(filename, { source, locations: events.map(({ fnLoc }) => ({ fnLoc })) });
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
      async buildEnd(error) {
        const { compiled, inputs } = state(this.environment);
        if (!this.meta?.watchMode) environments.delete(this.environment);
        if (error) return;
        if (this.meta?.watchMode && building) {
          // Cached modules may skip transform, but removed imports must not keep failing the build.
          const active = new Set(this.getModuleIds());
          for (const file of inputs.keys()) {
            if (active.has(file)) continue;
            inputs.delete(file);
            compiled.delete(file);
          }
        }
        if (inputs.size) {
          const { checkCoverage } = await import("./coverage.js");
          const diagnostics = new Set<string>();
          for (const target of checkCoverage(project, inputs)) {
            const location = `${relative(workspace, target.file)}:${target.line}:${target.column + 1}`;
            // An opt-out can also occur on a function for which no outcome was emitted.
            diagnostics.add(
              target.optOut
                ? withRepair(
                    "no-compiler-opt-out",
                    `${location} [react-memo/no-compiler-opt-out] ${target.name} が明示的に Compiler の対象から外されています。opt-out のディレクティブを削除してください。`,
                  )
                : withRepair(
                    "require-compilation",
                    `${location} [Unselected] ${target.name} が Compiler の対象に選ばれていません。関数の名前と宣言位置を確認してください。`,
                  ),
            );
          }
          if (diagnostics.size)
            this.error(`React Compiler rejected the build:\n${[...diagnostics].join("\n")}`);
        }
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
