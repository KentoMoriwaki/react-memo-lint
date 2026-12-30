import { dirname } from "node:path";
import type { CreateRule, ESTree, SourceCode } from "@oxlint/plugins";
import {
  definition,
  enclosingFunction,
  hookCall,
  propertyName,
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
function derived(source: SourceCode, typeOf: TypeOf, fn: FunctionNode, value: Node) {
  // A chain of alternatives can reach the same initializer through many paths.
  // An empty fallback is safe as a source of elements but not as a dependency.
  const values = new Map<Node, boolean>();
  const collections = new Map<Node, boolean>();

  function check(input: MaybeNode, selecting = false): boolean {
    const node = unwrap(input);
    if (!node) return true;
    const cache = selecting ? collections : values;
    const known = cache.get(node);
    if (known !== undefined) return known;
    cache.set(node, true); // Cyclic definitions cannot establish an existing reference.
    const result = inspect(node, selecting);
    cache.set(node, result);
    return result;
  }

  function inspect(node: Node, selecting: boolean): boolean {
    if (isPrimitive(typeOf, node)) return false;
    if (node.type === "ConditionalExpression")
      return check(node.consequent, selecting) || check(node.alternate, selecting);
    if (node.type === "LogicalExpression") {
      // The left operand of && is returned only when falsy, so it cannot
      // supply a new object. Either side of || and ?? can supply one.
      return (
        (node.operator !== "&&" && check(node.left, selecting)) || check(node.right, selecting)
      );
    }
    if (node.type === "MemberExpression") return check(node.object, true);
    if (node.type === "CallExpression") {
      const callee = unwrap(node.callee);
      // Reading an element is safe only if it wasn't created in this render.
      // In particular, trace through aliases to catch map(...).find(...).
      if (
        callee.type === "MemberExpression" &&
        typeOf.isCollectionRead(callee.object, propertyName(callee))
      )
        return check(callee.object, true);
      return !hookCall(source, node);
    }
    if (
      selecting &&
      node.type === "ArrayExpression" &&
      !node.elements.length &&
      (node.parent.type === "AssignmentPattern" ||
        node.parent.type === "LogicalExpression" ||
        node.parent.type === "ConditionalExpression")
    )
      return false;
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
      if (p.type === "AssignmentPattern" && check(p.right, selecting)) return true;
    }
    if (def.type !== "Variable") return false;
    if (def.parent.kind !== "const") return true;
    return check(def.node.init, selecting);
  }
  return check(value);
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
          "移動すると余計に動く場合は、同期に必要な ID や既存の要素だけを選んでください。" +
          "参照を保つ必要がある純粋な計算には {{boundary}} を使えます。文字列・数値・真偽値を返す場合は型を確認してください。",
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
