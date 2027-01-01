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
import { withRepair } from "./repair.js";
import { expressionTypes, isPrimitive } from "./types.js";
import { effectString } from "./effect-string.js";
import { effectFix } from "./effect-fix.js";

const effects = new Set(["useEffect", "useInsertionEffect", "useLayoutEffect"]);

type TypeOf = ReturnType<typeof expressionTypes>;
type Memo = "useMemo" | "useCallback";
type Collect = (call: ESTree.CallExpression, fn: FunctionNode, memo?: Memo) => void;

// Follow projections and local aliases back to the render that created the value.
// A rest binding allocates, even if the source itself is a prop or hook result.
function derived(
  source: SourceCode,
  typeOf: TypeOf,
  fn: FunctionNode,
  value: Node,
  collect: Collect,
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
      collect(node, fn, name);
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
        derived(source, typeOf, fn, p.right, collect, new Set(seen))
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

export const noEffectDerivedDependencies: CreateRule = {
  meta: {
    type: "problem",
    schema: [],
    fixable: "code",
    messages: {
      violation: withRepair(
        rule,
        "レンダー中に計算した参照です。Effect の中で計算し、依存配列には計算元の値を指定してください。" +
          "find のように移動すると余計に動く場合や、参照を共有する場合は {{boundary}} でメモ化してください。",
      ),
      memo: withRepair(
        rule,
        "Effect が依存する {{hook}} の依存配列に、レンダー中に計算した参照があります。" +
          "{{inside}} の中で計算し、依存配列には計算元の値を指定してください。参照を共有する場合は {{boundary}} でメモ化してください。",
      ),
      string: withRepair(
        rule,
        "Effect 専用の文字列は {{inside}} の中で組み立て、比較専用なら取り除いてください。" +
          "依存配列には元の値を指定してください。再取得や再接続が増えたら、差分比較と後始末の例を確認してください。",
      ),
      opaque: withRepair(
        rule,
        "{{target}} の依存を確認できません。依存配列をその場で書き、展開せずに各要素を指定してください。",
      ),
    },
  },
  create(context) {
    const source = context.sourceCode;
    const effectCalls = new Set<Node>();
    const inputs: { call: ESTree.CallExpression; fn: FunctionNode; dep: Node; memo?: Memo }[] = [];
    const visited = new Set<Node>();
    const collect: Collect = (call, fn, memo) => {
      if (visited.has(call)) return;
      visited.add(call);
      const deps = unwrap(call.arguments[1]);
      const opaque = (node: Node) =>
        context.report({
          node,
          messageId: "opaque",
          data: { target: memo ? "Effect が依存する " + memo : "Effect" },
        });
      if (deps?.type !== "ArrayExpression") return opaque(deps ?? call);
      for (const dep of deps.elements) {
        if (!dep || dep.type === "SpreadElement") opaque(dep ?? deps);
        else inputs.push({ call, fn, dep, memo });
      }
    };
    return {
      CallExpression(call) {
        if (!effects.has(reactAPI(source, call.callee) ?? "")) return;
        effectCalls.add(call);
        const fn = enclosingFunction(source, call);
        if (fn && call.arguments.length >= 2) collect(call, fn);
      },
      "Program:exit"() {
        if (!inputs.length) return;
        const typeOf = expressionTypes(
          context,
          inputs.map(({ dep }) => unwrap(dep)),
        );
        const project = findProject(dirname(context.filename));
        const forbid = project?.manualMemoization === "forbid";
        const boundary = forbid
          ? '"use memo" 付きの custom hook'
          : "`useMemo`（関数なら `useCallback`）";
        // Only follow explicit deps of memos reached from an Effect. Shared
        // memos append their inputs to this worklist once, even across Effects.
        for (const { call, fn, dep, memo } of inputs) {
          const inside = memo && !forbid ? memo : "Effect";
          if (effectString(source, dep, fn, effectCalls, typeOf)) {
            context.report({ node: dep, messageId: "string", data: { inside } });
          } else if (derived(source, typeOf, fn, dep, collect)) {
            context.report({
              node: dep,
              messageId: memo ? "memo" : "violation",
              data: { hook: memo, inside, boundary },
              fix: effectFix(context, project, call, dep, typeOf, !!memo),
            });
          }
        }
      },
    };
  },
};
