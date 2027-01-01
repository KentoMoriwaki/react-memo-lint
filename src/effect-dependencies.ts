import { dirname } from "node:path";
import type { CreateRule, ESTree, SourceCode } from "@oxlint/plugins";
import {
  definition,
  enclosingFunction,
  hookCall,
  reactAPI,
  unwrap,
  type FunctionNode,
  type MaybeNode,
  type Node,
} from "./ast.js";
import { findProject } from "./project.js";
import { reportOnly, reportOnlySchema, withRepair } from "./repair.js";
import { expressionTypes, isPrimitive } from "./types.js";
import { effectString } from "./effect-string.js";
import { effectFix } from "./effect-fix.js";

const effects = new Set(["useEffect", "useInsertionEffect", "useLayoutEffect"]);

type TypeOf = ReturnType<typeof expressionTypes>;
type Memo = "useMemo" | "useCallback";
type Memos = Map<ESTree.CallExpression, { fn: FunctionNode; name: Memo }>;

// Follow projections and local aliases back to the render that created the value.
// A rest binding allocates, even if the source itself is a prop or hook result.
function isDerived(
  memos: Memos,
  source: SourceCode,
  typeOf: TypeOf,
  fn: FunctionNode,
  value: Node,
  seen = new Set<Node>(),
): boolean {
  let node: MaybeNode = unwrap(value);
  while (node && !seen.has(node)) {
    seen.add(node);
    if (isPrimitive(typeOf, node)) return false;
    if (node.type === "MemberExpression") {
      if (node.computed && node.property.type !== "Literal") return true;
      node = unwrap(node.object);
      continue;
    }
    if (node.type === "CallExpression") {
      const name = reactAPI(source, node.callee);
      if (name !== "useMemo" && name !== "useCallback") return !hookCall(source, node);
      memos.set(node, { fn, name });
      return false;
    }
    if (node.type !== "Identifier") return true;
    const def = definition(source, node);
    if (!def) return false;
    if (def.type === "Parameter") {
      if (def.node !== fn) return false;
    } else {
      if (enclosingFunction(source, def.node) !== fn) return false;
      if (def.type === "FunctionName" || def.type === "ClassName") return true;
      if (def.type !== "Variable") return false;
    }
    for (let p: MaybeNode = def.name; p && p !== def.node; p = p.parent) {
      if (p.type === "RestElement") return true;
      if (
        p.type === "AssignmentPattern" &&
        isDerived(memos, source, typeOf, fn, p.right, new Set(seen))
      )
        return true;
    }
    if (def.type !== "Variable") return false;
    if (def.parent.kind !== "const") return true;
    node = unwrap(def.node.init);
  }
  return true;
}

const rule = "no-effect-derived-dependencies";

const messages = {
  violation:
    "レンダー中に計算した参照です。Effect の中で計算し、依存配列には計算元の値を指定してください。" +
    "find のように移動すると余計に動く場合や、参照を共有する場合は {{boundary}} でメモ化してください。",
  string:
    "Effect 専用の文字列は Effect の中で組み立て、比較専用なら取り除いてください。" +
    "依存配列には元の値を指定してください。再取得や再接続が増えたら、差分比較と後始末の例を確認してください。",
  opaque:
    "Effect の依存を確認できません。依存配列をその場で書き、展開せずに各要素を指定してください。",
};

export const noEffectDerivedDependencies: CreateRule = {
  meta: {
    type: "problem",
    schema: reportOnlySchema,
    fixable: "code",
    messages: Object.fromEntries(
      Object.entries(messages).map(([id, text]) => [id, withRepair(rule, text)]),
    ),
  },
  create(context) {
    const readOnly = context.options[0] === reportOnly;
    // The staged repair guide assumes the build also runs the bundled Compiler.
    const diagnostic = (messageId: keyof typeof messages) =>
      readOnly ? { message: messages[messageId] } : { messageId };
    const source = context.sourceCode;
    const calls = new Set<Node>();
    const inputs: { call: ESTree.CallExpression; fn: FunctionNode; dep: Node }[] = [];
    return {
      CallExpression(call) {
        if (!effects.has(reactAPI(source, call.callee) ?? "")) return;
        calls.add(call);
        if (call.arguments.length < 2) return;
        const fn = enclosingFunction(source, call);
        if (!fn) return;
        const deps = unwrap(call.arguments[1]);
        if (deps.type !== "ArrayExpression")
          return context.report({ node: deps, ...diagnostic("opaque") });
        for (const dep of deps.elements) {
          if (!dep || dep.type === "SpreadElement")
            context.report({ node: dep ?? deps, ...diagnostic("opaque") });
          else inputs.push({ call, fn, dep });
        }
      },
      "Program:exit"() {
        if (!inputs.length) return;
        const typeOf = expressionTypes(
          context,
          inputs.map(({ dep }) => unwrap(dep)),
        );
        const project = findProject(dirname(context.filename));
        const forbid = project?.manualMemoization === "forbid";
        // Shared memos need only one check, even across multiple Effects.
        // Iteration also visits upstream memos added while checking their users.
        const memos: Memos = new Map();
        const derived = isDerived.bind(null, memos);
        const boundary = forbid
          ? '"use memo" 付きの custom hook'
          : "`useMemo`（関数なら `useCallback`）";
        for (const { call, fn, dep } of inputs) {
          if (effectString(source, dep, fn, calls, typeOf)) {
            context.report({ node: dep, ...diagnostic("string") });
          } else if (derived(source, typeOf, fn, dep)) {
            context.report({
              node: dep,
              ...diagnostic("violation"),
              data: { boundary },
              fix: readOnly ? undefined : effectFix(context, project, call, dep, typeOf),
            });
          }
        }

        for (const [call, { fn, name }] of memos) {
          const report = (node: Node, text: string, fixable = false) =>
            context.report({
              node,
              message: readOnly ? text : withRepair(rule, text),
              fix:
                !readOnly && fixable
                  ? effectFix(context, project, call, node, typeOf, true)
                  : undefined,
            });
          const opaque = (node: Node) =>
            report(
              node,
              `Effect が依存する ${name} の依存を確認できません。依存配列をその場で書き、展開せずに各要素を指定してください。`,
            );
          const deps = unwrap(call.arguments[1]);
          if (deps?.type !== "ArrayExpression") {
            opaque(deps ?? call);
            continue;
          }
          const inside = forbid ? "Effect" : name;
          for (const dep of deps.elements) {
            if (!dep || dep.type === "SpreadElement") {
              opaque(dep ?? deps);
            } else if (effectString(source, dep, fn, calls, typeOf)) {
              report(
                dep,
                `Effect 専用の文字列は ${inside} の中で組み立て、比較専用なら取り除いてください。依存配列には元の値を指定してください。`,
              );
            } else if (derived(source, typeOf, fn, dep)) {
              report(
                dep,
                `Effect が依存する ${name} の依存配列に、レンダー中に計算した参照があります。` +
                  `${inside} の中で計算し、依存配列には計算元の値を指定してください。参照を共有する場合は ${boundary} でメモ化してください。`,
                true,
              );
            }
          }
        }
      },
    };
  },
};
