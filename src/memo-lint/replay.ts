import type { CompilerEvent, FunctionEvent } from "../compile.js";
import type { MemoIR, HirFunction, Logger } from "./ir.js";

// Turns the Compiler's memoIr back into the passes the detector reads. Their
// shape follows logger.debugLogIRs of babel-plugin-react-compiler.
export function reviveFunction(hir: MemoIR["hir"]): HirFunction {
  const blocks = hir.blocks.map((block) => {
    return [
      block.id,
      {
        ...block,
        phis: block.phis.map((phi) => ({
          ...phi,
          operands: new Map(phi.operands.entries()),
        })),
      },
    ] as const;
  });
  return { ...hir, body: { blocks: new Map(blocks) } };
}

function replayPasses(
  { fnLoc, fnName }: FunctionEvent,
  memoIr: MemoIR,
  log: Logger["debugLogIRs"],
) {
  log({ kind: "hir", name: "HIR", value: { id: fnName, loc: fnLoc } });
  // A bailout leaves the snapshot incomplete.
  if (!memoIr.prunedScopes) return;
  log({
    kind: "hir",
    name: "FlattenReactiveLoopsHIR",
    value: {
      body: {
        blocks: new Map(
          memoIr.scopesBeforeHookFlattening.map((id) => [
            id,
            { terminal: { kind: "scope", scope: { id } } },
          ]),
        ),
      },
    },
  });
  log({
    kind: "hir",
    name: "FlattenScopesWithHooksOrUseHIR",
    value: reviveFunction(memoIr.hir),
  });
  log({
    kind: "reactive",
    name: "PruneHoistedContexts",
    value: {
      body: memoIr.prunedScopes.map(({ scope, declarations }) => ({
        kind: "pruned-scope",
        scope: { id: scope, declarations: { size: declarations } },
        instructions: [],
      })),
    },
  });
}

/** Feed the events of compileSource(…, { memoIr: true }) to a logger. */
export function replay(filename: string, events: CompilerEvent[], logger: Logger) {
  for (const event of events) {
    if (event.kind === "TransformError") throw new Error(`${filename}: ${event.reason}`);
    // Without a complete snapshot, dropped memoization would pass unreported.
    if (event.kind === "CompileSuccess" && !event.memoIr?.prunedScopes)
      throw new Error(
        `${filename}:${event.fnLoc.start.line} The Compiler reported no memoization snapshot`,
      );
    if (event.memoIr) replayPasses(event, event.memoIr, logger.debugLogIRs);
    logger.logEvent(filename, event);
  }
}
