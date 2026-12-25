import type {
  TransformOptions,
  TransformResult,
  ReactCompilerOptions,
  OxcError,
} from "../compiler/index.js";
import type { Target } from "./inventory.js";
import type { MemoIR } from "./memo-lint/ir.js";
import { transform, transformSync } from "../compiler/index.js";
import { compilerOptions, lintOptions } from "./options.js";

export interface Position {
  line: number;
  column: number;
}
type Offset = Position & { index: number };
export interface EventLocation {
  fnLoc: { start: Offset } | null;
}
export interface Diagnostic {
  category: string | null;
  reason: string;
  description?: string;
  loc: { start: Offset | null };
  details?: { kind: "error" | "hint"; loc: { start: Offset } | null; message: string }[];
}
export type FunctionEvent = {
  fnLoc: { start: Offset };
  fnName: string | null;
  memoIr: MemoIR | null;
} & (
  | { kind: "CompileSuccess"; memoSlots: number | null }
  | { kind: "CompileSkip"; reason: string | null }
  | { kind: "CompileError"; detail: Diagnostic }
  | { kind: "PipelineError"; data: string | null }
);
export type CompilerEvent = FunctionEvent | { kind: "TransformError"; fnLoc: null; reason: string };
export type Compilation = ReturnType<typeof compileSource>;
interface Options {
  sourcemap?: boolean;
  memoIr?: boolean;
}
function transformOptions(
  filename: string,
  options: ReactCompilerOptions,
  { sourcemap = false, memoIr = false }: Options = {},
): TransformOptions {
  return {
    // A .cts file using ESM exports needs an ESM runtime import in Vite's browser bundle.
    sourceType: filename.endsWith(".cts") ? "unambiguous" : undefined,
    // Vite and the analysis tools handle JSX after the Compiler.
    jsx: "preserve",
    sourcemap,
    reactCompiler: {
      ...options,
      reportDiagnostics: true,
      reportCompilationOutcomes: true,
      reportMemoIr: memoIr,
    },
  };
}

/** Offset → 1-based line and 0-based UTF-16 column, like Babel and ESLint. */
function locator(source: string) {
  const starts = [0];
  for (const match of source.matchAll(/\r\n|[\n\r\u2028\u2029]/g))
    starts.push(match.index + match[0].length);
  return (index: number) => {
    let low = 0;
    let high = starts.length;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (starts[middle] <= index) low = middle;
      else high = middle;
    }
    return { line: low + 1, column: index - starts[low], index };
  };
}

// Outcomes use UTF-16 offsets, but diagnostic labels use UTF-8 byte offsets.
function labelLocator(
  source: string,
  locate: ReturnType<typeof locator>,
): ReturnType<typeof locator> {
  const bytes = Buffer.from(source);
  return bytes.length === source.length
    ? locate
    : (offset) => locate(bytes.toString("utf8", 0, offset).length);
}

function diagnosticDetail(error: OxcError, locate: ReturnType<typeof locator>): Diagnostic {
  const category = error.code?.name ?? null;
  const reason = error.message;
  const start = error.labels[0] ? locate(error.labels[0].start) : null;
  // A Todo's reason says everything its label and generic help do.
  if (category === "Todo") return { category, reason, loc: { start } };
  const [description, hint] = (error.helpMessage ?? "").split(/\n\n(?=Hint: )/);
  const labels = error.labels.filter(
    (label): label is typeof label & { message: string } => !!label.message,
  );
  // A dependency diagnostic starts with a label for the list as a whole.
  const specific = labels.filter((label) =>
    /^(?:Missing|Unnecessary) dependency /.test(label.message),
  );
  return {
    category,
    reason,
    description,
    loc: { start },
    details: [
      ...(specific.length ? specific : labels).map((label) => ({
        kind: "error" as const,
        loc: { start: locate(label.start) },
        message: label.message,
      })),
      ...(hint ? [{ kind: "hint" as const, loc: null, message: hint }] : []),
    ],
  };
}

/** One event for each function the Compiler considered. */
function compilerEvents(source: string, result: TransformResult): CompilerEvent[] {
  const reasons = result.errors.map((error) => error.message).join("\n");
  if (result.fatal) return [{ kind: "TransformError", fnLoc: null, reason: reasons }];
  const locate = locator(source);
  const locateLabel = labelLocator(source, locate);
  return (result.compilationOutcomes ?? []).map((outcome) => {
    const memoIr: MemoIR | null = outcome.memoIr ? JSON.parse(outcome.memoIr) : null;
    const event = {
      fnLoc: { start: locate(outcome.start) },
      fnName: memoIr?.hir?.id ?? null,
      memoIr,
    };
    switch (outcome.kind) {
      case "compiled":
        return {
          ...event,
          kind: "CompileSuccess",
          memoSlots: outcome.memoSlots,
        };
      case "optedOut":
        return { ...event, kind: "CompileSkip", reason: outcome.reason };
      case "bailout": {
        const error = result.errors.find(
          (candidate) =>
            candidate.message === outcome.reason &&
            candidate.labels.some((label) => {
              const { index } = locateLabel(label.start);
              return index >= outcome.start && index < outcome.end;
            }),
        );
        return error
          ? {
              ...event,
              kind: "CompileError",
              detail: diagnosticDetail(error, locateLabel),
            }
          : { ...event, kind: "PipelineError", data: outcome.reason };
      }
      // The Compiler left the function alone for a reason of its own. A
      // future outcome must fail as well instead of passing unnoticed.
      default:
        return {
          ...event,
          kind: "PipelineError",
          data: outcome.reason ?? outcome.kind,
        };
    }
  });
}

export function compileSource(filename: string, source: string, options?: Options) {
  const result = transformSync(
    filename,
    source,
    transformOptions(filename, compilerOptions, options),
  );
  return {
    events: compilerEvents(source, result),
    code: result.fatal ? undefined : result.code,
    map: result.map,
  };
}

export async function compileModule(filename: string, source: string) {
  const result = await transform(
    filename,
    source,
    transformOptions(filename, compilerOptions, { sourcemap: true, memoIr: true }),
  );
  return {
    events: compilerEvents(source, result),
    code: result.code,
    map: result.map,
  };
}

/** Diagnostics for the Compiler rules of eslint-plugin-react-hooks. */
export function lintSource(filename: string, source: string) {
  const result = transformSync(filename, source, transformOptions(filename, lintOptions));
  const locate = labelLocator(source, locator(source));
  return result.errors.map((error) => ({
    category: error.code?.name ?? null,
    loc: error.labels[0]
      ? {
          start: locate(error.labels[0].start),
          end: locate(error.labels[0].end),
        }
      : null,
    message: [error.message, ...error.labels.map((label) => label.message), error.helpMessage]
      .filter(Boolean)
      .join("\n\n"),
  }));
}

export function classifyEvent(event: CompilerEvent) {
  switch (event.kind) {
    case "CompileSuccess":
      return "success";
    case "CompileSkip":
      return "skip";
    case "CompileError":
    case "PipelineError":
    case "TransformError":
      return "failure";
    default:
      throw new Error(`Unrecognized React Compiler event: ${(event as CompilerEvent).kind}`);
  }
}

export function eventDiagnostic(file: string, event: CompilerEvent) {
  const detail = event.kind === "CompileError" ? event.detail : undefined;
  return {
    file,
    line: event.fnLoc?.start.line ?? detail?.loc?.start?.line ?? 1,
    column: (event.fnLoc?.start.column ?? detail?.loc?.start?.column ?? 0) + 1,
    kind: event.kind,
    reason:
      ("reason" in event ? event.reason : "data" in event ? event.data : detail?.reason) ??
      event.kind,
  };
}

// An arrow's body may itself be a function. Only the function start identifies
// the candidate that produced an outcome, including a bailout or an opt-out.
export function unselectedTargets(
  targets: Target[],
  results: ReadonlyMap<string, EventLocation[]>,
) {
  const selected = new Map<string, Set<string>>();
  return targets.filter(({ file, line, column }) => {
    if (!selected.has(file)) {
      const starts = new Set<string>();
      for (const { fnLoc } of results.get(file) ?? []) {
        if (fnLoc?.start) starts.add(`${fnLoc.start.line}:${fnLoc.start.column}`);
      }
      selected.set(file, starts);
    }
    return !selected.get(file)!.has(`${line}:${column}`);
  });
}
