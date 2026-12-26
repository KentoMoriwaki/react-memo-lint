import { traverse } from "@babel/core";
import { compileSource, type Compilation } from "./compile.js";
import { inspect, nameOf, parse, parseCompiled } from "./inspect.js";
import { analyze } from "./memo-lint/analyze.js";

/** One-based line and zero-based UTF-16 column. */
export interface Position {
  line: number;
  column: number;
}
export interface DroppedDiagnostic {
  rule: "no-dropped-memoization";
  loc: Position | null;
  message: string;
}
export interface Computation {
  /** Identity within this function. */
  guardId: number;
  /** Strings are source inputs. Numbers refer to other guards in this function. */
  inputs: (string | number)[];
  initialOnly: boolean;
  unit: "value" | "function" | "jsx" | "return" | "conditional" | "expression";
  /** Inclusive last line of the original declaration, return, JSX element or expression. */
  endLine: number;
  start: number;
  /** Generated comparison expression. */
  condition: string;
  name: string;
  line: number;
  deps: string[];
}
export type FunctionAnalysis = {
  /** UTF-16 offset of the function, not its declaration's name or body. */
  start: number;
} & (
  | {
      status: "compiled";
      memoSlots: number | null;
      dropped: DroppedDiagnostic[] | null;
      computations: Computation[] | null;
    }
  | { status: "optedOut" | "bailout"; reason: string | null; loc: Position | null }
);
export type Analysis =
  | { status: "ok"; functions: FunctionAnalysis[] }
  | { status: "error"; reason: string };

// Use the same fully formatted messages as the lint plugins. A single scope
// can produce several diagnostics, each with its own reporting position.
function droppedDiagnostics(filename: string, source: string, result: Compilation) {
  const byFunction = new Map<string, DroppedDiagnostic[]>();
  for (const { rule, functionLoc, loc, message } of analyze(filename, source, result, undefined, {
    vite: true,
  })) {
    if (rule !== "no-dropped-memoization") continue;
    if (!functionLoc) throw new Error("Missing function location for " + rule);
    const key = locationKey(functionLoc);
    const diagnostics = byFunction.get(key) ?? [];
    diagnostics.push({ rule, loc: loc ?? null, message });
    byFunction.set(key, diagnostics);
  }
  return byFunction;
}

function locationKey({ line, column }: Position) {
  return `${line}:${column}`;
}

// Generated guards are optional evidence. Never infer a cache from HIR dependencies.
function addComputations(
  filename: string,
  source: string,
  result: Compilation,
  functions: FunctionAnalysis[],
) {
  const compiled = new Map<number, Parameters<typeof inspect>[1]>();
  traverse(parseCompiled(filename, source, result), {
    Function(path) {
      const name = nameOf(path);
      if (name?.loc) compiled.set(name.loc.start.index, path);
      path.skip();
    },
  });
  const byStart = new Map(functions.map((fn) => [fn.start, fn]));
  const events = new Map(result.events.map((event) => [event.fnLoc?.start.index, event]));
  traverse(parse(filename, source), {
    Function(path) {
      const name = nameOf(path);
      if (name?.start == null || path.node.start == null) return;
      const generated = compiled.get(name.start);
      const fn = byStart.get(path.node.start);
      const event = events.get(path.node.start);
      if (
        !generated ||
        nameOf(generated)?.name !== name.name ||
        fn?.status !== "compiled" ||
        event?.kind !== "CompileSuccess"
      )
        return;
      try {
        const computations: Computation[] = [];
        for (const row of inspect(path, generated, event, {
          intrinsicJsx: true,
          expressions: true,
        })) {
          const {
            guardId,
            condition,
            start,
            name,
            line,
            endLine,
            unit,
            inputs,
            initialOnly,
            deps,
          } = row;
          if (guardId === null || condition === null) continue;
          computations.push({
            guardId,
            condition,
            start,
            name,
            line,
            endLine,
            unit,
            inputs,
            initialOnly,
            deps,
          });
        }
        fn.computations = computations;
      } catch {
        // Unknown emitted pattern. Other functions can still have usable mappings.
      }
    },
  });
}

/** File-local Compiler observations. No project or user config is loaded.
 * A null evidence field means unavailable, distinct from an observed empty list.
 */
export function analyzeSource(filename: string, source: string): Analysis {
  const result = compileSource(filename, source, { memoIr: true, sourcemap: true });
  const hasCompiled = result.events.some((event) => event.kind === "CompileSuccess");
  let diagnostics: Map<string, DroppedDiagnostic[]> | null = null;
  if (hasCompiled) {
    try {
      diagnostics = droppedDiagnostics(filename, source, result);
    } catch {
      // Preserve Compiler outcomes and cache mappings if diagnostics are unavailable.
    }
  }
  const functions: FunctionAnalysis[] = [];
  for (const event of result.events) {
    if (event.kind === "TransformError") return { status: "error", reason: event.reason };
    const start = event.fnLoc.start.index;
    if (event.kind === "CompileSuccess") {
      functions.push({
        start,
        status: "compiled",
        memoSlots: event.memoSlots,
        dropped: diagnostics ? (diagnostics.get(locationKey(event.fnLoc.start)) ?? []) : null,
        computations: null,
      });
    } else if (event.kind === "CompileSkip") {
      functions.push({ start, status: "optedOut", reason: event.reason, loc: event.fnLoc.start });
    } else if (event.kind === "CompileError") {
      functions.push({
        start,
        status: "bailout",
        reason: event.detail.reason,
        loc: event.detail.loc.start,
      });
    } else {
      functions.push({ start, status: "bailout", reason: event.data, loc: null });
    }
  }
  if (hasCompiled) {
    try {
      // inspect's parser enables JSX for .tsx files.
      addComputations(
        /\.[cm]?jsx?$/i.test(filename) ? filename + ".tsx" : filename,
        source,
        result,
        functions,
      );
    } catch {
      // A missing source map or unsupported syntax must not hide Compiler outcomes.
    }
  }
  return { status: "ok", functions };
}
