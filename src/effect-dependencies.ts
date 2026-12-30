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
import { restoredDependency } from "./effect-serialization.js";
import { effectFix } from "./effect-fix.js";

const effects = new Set(["useEffect", "useInsertionEffect", "useLayoutEffect"]);

type TypeOf = ReturnType<typeof expressionTypes>;

// Follow projections and local aliases back to the render that created the value.
// A rest binding allocates, even if the source itself is a prop or hook result.
function derived(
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
    if (
      node.type === "LogicalExpression" &&
      node.operator === "??" &&
      node.right.type === "Literal" &&
      node.right.value === null
    ) {
      node = unwrap(node.left);
      continue;
    }
    if (node.type === "MemberExpression") {
      node = unwrap(node.object);
      continue;
    }
    if (node.type === "CallExpression") return !hookCall(source, node);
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
      if (p.type === "AssignmentPattern" && derived(source, typeOf, fn, p.right, new Set(seen)))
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
        "レンダー中の計算結果が新しい参照になると、意図せず Effect が再実行されます。" +
          "Effect の中で計算し、依存配列には計算元の値を指定してください。" +
          "ほかでも参照を共有する場合は {{boundary}} を使ってください。文字列・数値・真偽値を返す場合は型を確認してください。",
      ),
      restored: withRepair(
        rule,
        "依存配列で比較するために文字列に変換し、Effect 内で復元しています。変換と復元を外し、元の値を依存配列に指定してください。",
      ),
      opaque: withRepair(
        rule,
        "Effect の依存を確認できません。依存配列をその場で書き、展開せずに各要素を指定してください。",
      ),
    },
  },
  create(context) {
    const source = context.sourceCode;
    const inputs: { call: ESTree.CallExpression; fn: FunctionNode; dep: Node }[] = [];
    return {
      CallExpression(call) {
        if (call.arguments.length < 2 || !effects.has(reactAPI(source, call.callee) ?? "")) return;
        const fn = enclosingFunction(source, call);
        if (!fn) return;
        const deps = unwrap(call.arguments[1]);
        if (deps.type !== "ArrayExpression")
          return context.report({ node: deps, messageId: "opaque" });
        for (const dep of deps.elements) {
          if (!dep || dep.type === "SpreadElement")
            context.report({ node: dep ?? deps, messageId: "opaque" });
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
        for (const { call, fn, dep } of inputs) {
          if (restoredDependency(source, dep, call.arguments[0], typeOf)) {
            context.report({ node: dep, messageId: "restored" });
          } else if (derived(source, typeOf, fn, dep)) {
            const boundary = forbid
              ? '"use memo" 付きの custom hook'
              : "`useMemo`（関数なら `useCallback`）";
            context.report({
              node: dep,
              messageId: "violation",
              data: { boundary },
              fix: effectFix(context, project, call, dep, typeOf),
            });
          }
        }
      },
    };
  },
};
