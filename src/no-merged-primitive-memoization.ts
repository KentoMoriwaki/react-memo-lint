import type { CreateRule, ESTree, Scope } from "@oxlint/plugins";
import { TypeFlags } from "typescript/sync";
import { analyzeSource, type Analysis } from "./analysis.js";
import { definition, enclosingFunction, hookCall } from "./ast.js";
import { expressionTypes, programFor } from "./types.js";

interface Argument {
  arg: ESTree.IdentifierReference;
  init: ESTree.CallExpression;
  producer: number;
}

interface Candidate {
  args: Argument[];
  fn: number;
  consumer: number;
}

function conversion(flags: number) {
  // Don't widen a literal type or turn a nullable value into a primitive.
  if (flags & TypeFlags.String) return "String";
  if (flags & TypeFlags.Boolean) return "Boolean";
  if (flags & TypeFlags.Number) return "Number";
}

function shadowed(scope: Scope | null, name: string) {
  for (; scope; scope = scope.upper) {
    if (scope.set.get(name)?.defs.length) return true;
  }
  return false;
}

// Both declaration names (or the return keyword) precede the edit, so
// their UTF-16 offsets are stable. Guard IDs are local to one compilation.
function caches(analysis: Analysis, candidate: Candidate) {
  if (analysis.status !== "ok") return;
  const fn = analysis.functions.find((f) => f.start === candidate.fn);
  if (fn?.status !== "compiled" || fn.dropped?.length !== 0 || !fn.computations) return;

  const consumer = fn.computations.find(
    (r) => r.start === candidate.consumer && (r.unit === "value" || r.unit === "return"),
  );
  if (!consumer) return;
  const producer = (start: number) =>
    fn.computations?.find((r) => r.start === start && r.unit === "value");
  return { producer, consumer };
}

function compare(
  filename: string,
  text: string,
  baseline: Analysis,
  candidate: Candidate,
  typed: { arg: ESTree.IdentifierReference; producer: number; suggestion: string }[],
) {
  const before = caches(baseline, candidate);
  if (!before) return;
  const inputs = before.consumer.inputs;
  if (!inputs.length || inputs.some((input) => typeof input !== "string" || input.includes("…")))
    return;
  // Two arguments can keep each other in the shared guard. Test them
  // together and describe only the exact edit we compiled.
  const edits = typed.filter(
    ({ producer }) => before.producer(producer)?.guardId === before.consumer.guardId,
  );
  if (!edits.length) return;
  let trial = text;
  for (const { arg, suggestion } of edits.toReversed()) {
    const [start, end] = arg.range;
    trial = trial.slice(0, start) + suggestion + trial.slice(end);
  }
  const after = caches(analyzeSource(filename, trial), candidate);
  if (!after) return;
  const changes = new Map<number, string>();
  for (const { arg, producer } of edits) {
    const row = after.producer(producer);
    if (
      !row ||
      row.guardId === after.consumer.guardId ||
      row.inputs.length >= inputs.length ||
      !row.inputs.every((input) => inputs.includes(input))
    )
      return;
    changes.set(producer, `\`${arg.name}\` は [${row.inputs.join(", ")}]`);
  }
  const suggestions = edits.map((e) => "`" + e.suggestion + "`").join("、");
  return {
    node: edits[0].arg,
    message: `引数を ${suggestions} にすると、呼び出しと共通だったキャッシュの比較条件 [${inputs.join(", ")}] が分かれ、${[...changes.values()].join("、")} になります。変換しても値が変わらないことを確認してください。`,
  };
}

export const noMergedPrimitiveMemoization: CreateRule = {
  meta: { type: "suggestion", schema: [] },
  create(context) {
    const source = context.sourceCode;
    const candidates: Candidate[] = [];
    return {
      CallExpression(call) {
        const parent = call.parent;
        const consumer =
          parent.type === "VariableDeclarator" && parent.id.type === "Identifier"
            ? parent.id
            : parent.type === "ReturnStatement"
              ? parent
              : undefined;
        if (!consumer || hookCall(source, call)) return;
        const fn = enclosingFunction(source, call);
        if (!fn) return;
        const args: Argument[] = [];
        for (const arg of call.arguments) {
          if (arg.type !== "Identifier") continue;
          const def = definition(source, arg);
          if (
            def?.type !== "Variable" ||
            def.parent.kind !== "const" ||
            def.node.id.type !== "Identifier" ||
            def.node.init?.type !== "CallExpression" ||
            def.node.range[0] >= call.range[0] ||
            enclosingFunction(source, def.node) !== fn ||
            hookCall(source, def.node.init)
          )
            continue;
          args.push({ arg, init: def.node.init, producer: def.node.id.range[0] });
        }
        if (args.length) candidates.push({ args, fn: fn.range[0], consumer: consumer.range[0] });
      },
      "Program:exit"() {
        if (!candidates.length) return;
        const { filename } = context;
        const { text } = source;
        const options = programFor(filename, text).getCompilerOptions();
        if (!(options.strictNullChecks ?? options.strict)) return;
        const typeOf = expressionTypes(
          context,
          candidates.flatMap(({ args }) => args.flatMap(({ arg, init }) => [arg, init])),
        );
        let baseline: Analysis | undefined;
        for (const candidate of candidates) {
          const typed = candidate.args.flatMap(({ arg, init, producer }) => {
            const wrap = conversion(typeOf(arg)?.flags ?? 0);
            if (
              !wrap ||
              conversion(typeOf(init)?.flags ?? 0) !== wrap ||
              shadowed(source.getScope(arg), wrap)
            )
              return [];
            return [{ arg, producer, suggestion: wrap + "(" + source.getText(arg) + ")" }];
          });
          if (!typed.length) continue;
          baseline ??= analyzeSource(filename, text);
          const report = compare(filename, text, baseline, candidate, typed);
          if (report) context.report(report);
        }
      },
    };
  },
};
