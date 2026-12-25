import type { Position, FunctionEvent, Diagnostic } from "../compile.js";

// The subset of the pinned Compiler's JSON snapshot consumed by the detector.
type Location = { start: Position } | null;
export interface Place {
  kind: "Identifier";
  identifier: {
    id: number;
    name: { kind: string; value: string } | null;
    scope: { id: number } | null;
  };
  effect: string;
}
type Argument = Place | { kind: "Spread"; place: Place };
type Pattern =
  | { kind: "ArrayPattern"; items: (Argument | null)[] }
  | { kind: "ObjectPattern"; properties: { kind: "Spread" | "ObjectProperty"; place: Place }[] };
export interface MemoScope {
  id: number;
  loc: Location;
  range: { start: number; end: number };
}
interface Value {
  kind: string;
  place?: Place;
  lvalue?: { kind: string; place?: Place; pattern?: Pattern };
  value?: Place;
  binding?: { name: string };
  property?: string | number | Place;
  callee?: Place;
  receiver?: Place;
  args?: Argument[];
  loweredFunc?: { func: { context: Place[] } };
}
export interface Instruction {
  id: number;
  loc: Location;
  lvalue: Place;
  value: Value;
  effects: { kind: string; from?: Place; into?: Place; value?: Place }[];
}
interface Block<Operands> {
  id: number;
  instructions: Instruction[];
  phis: { place: Place; operands: Operands }[];
  terminal: { id: number; kind: string; scope?: MemoScope };
}
export interface MemoIR {
  scopesBeforeHookFlattening: number[];
  hir: { id: string | null; params: Argument[]; blocks: Block<Place[]>[] };
  prunedScopes?: { scope: number; declarations: number }[];
}
export interface HirFunction {
  params: Argument[];
  body: { blocks: Map<number, Block<Map<number, Place>>> };
}

export type ReactiveBlock = (
  | {
      kind: "pruned-scope" | "scope";
      scope: { id: number; declarations: { size: number } };
      instructions: ReactiveBlock;
    }
  | {
      kind: "terminal";
      terminal: Partial<
        Record<"consequent" | "alternate" | "block" | "handler" | "loop", ReactiveBlock>
      > & { cases?: { block?: ReactiveBlock }[] };
    }
)[];
type Pass =
  | { kind: "hir"; name: "HIR"; value: { id: string | null; loc: Location } }
  | {
      kind: "hir";
      name: "FlattenReactiveLoopsHIR";
      value: {
        body: { blocks: Map<number, { terminal: { kind: "scope"; scope: { id: number } } }> };
      };
    }
  | { kind: "hir"; name: "FlattenScopesWithHooksOrUseHIR"; value: HirFunction }
  | { kind: "reactive"; name: "PruneHoistedContexts"; value: { body: ReactiveBlock } };

// The logger also accepts Babel's wrapped diagnostics.
export interface Logger {
  debugLogIRs(pass: Pass): void;
  logEvent(
    filename: string,
    event: {
      kind: FunctionEvent["kind"] | "CompileUnexpectedThrow";
      fnLoc: Location;
      fnName: string | null;
      detail?: Partial<Diagnostic> & { options?: Diagnostic };
      data?: string | null;
    },
  ): void;
}
