import type { Context, CreateRule, Definition } from "@oxlint/plugins";
import type { Node, MaybeNode, FunctionNode } from "./ast.js";
import { expressionType } from "./types.js";
import { suppressesReact } from "./suppression.js";
import ts from "typescript";
import {
  componentName,
  definition,
  enclosingFunction,
  hookCall,
  isFunction,
  propertyName,
  reactAPI,
  unwrap,
  walk,
} from "./ast.js";

import { noManualMemoization } from "./no-manual-memoization.js";

const effects = new Set(["useEffect", "useLayoutEffect", "useInsertionEffect"]);

function rule(message: string, create: CreateRule["create"]): CreateRule {
  return {
    meta: { type: "problem", schema: [], messages: { violation: message } },
    create,
  };
}

const noCompilerOptOut = rule(
  "React Compiler の対象から外すディレクティブを削除してください。",
  (context) => ({
    ExpressionStatement(node) {
      if (node.directive && ["use no memo", "use no forget"].includes(node.directive)) {
        context.report({ node, messageId: "violation" });
      }
    },
  }),
);

const noLintSuppression = rule(
  "React のルールや lint 全体を無効にするコメントを削除してください。",
  (context) => ({
    Program() {
      for (const comment of context.sourceCode.getAllComments()) {
        if (suppressesReact(comment.value)) {
          context.report({ loc: comment.loc, messageId: "violation" });
        }
      }
    },
  }),
);

function isRef(context: Context, expression: MaybeNode, seen = new Set<Node>()): boolean {
  const source = context.sourceCode;
  expression = unwrap(expression);
  if (!expression || seen.has(expression)) return false;
  seen.add(expression);
  const type = expressionType(context, expression);
  if (["RefObject", "MutableRefObject"].includes(type?.getSymbol()?.name ?? "")) return true;
  if (expression.type === "CallExpression") return reactAPI(source, expression.callee) === "useRef";
  const def = definition(source, expression);
  return (
    def?.type === "Variable" &&
    def.node.id.type === "Identifier" &&
    isRef(context, def.node.init, seen)
  );
}

// Rest patterns construct a new value; default initializers in local
// destructuring can also compute a value instead of projecting the input.
function derivedBinding(def: Definition) {
  for (let node: MaybeNode = def.name; node && node !== def.node; node = node.parent) {
    if (
      node.type === "RestElement" ||
      (def.type === "Variable" && node.type === "AssignmentPattern")
    )
      return true;
  }
  return false;
}

// An effect may depend on a direct binding or projection of a parameter or hook result,
// but not on a value computed during render. Follow aliases/destructuring using lexical scopes.
function dependencyOrigin(
  context: Context,
  expression: MaybeNode,
  fn: FunctionNode | undefined,
  seen = new Set<Node>(),
  throughBinding = false,
): boolean {
  const source = context.sourceCode;
  expression = unwrap(expression);
  if (!expression || seen.has(expression)) return false;
  seen.add(expression);
  if (expression.type === "CallExpression") return throughBinding && hookCall(source, expression);
  if (expression.type === "MemberExpression") {
    if (propertyName(expression) === "current" && isRef(context, expression.object)) return false;
    if (expression.computed && expression.property.type !== "Literal") return false;
    return dependencyOrigin(context, expression.object, fn, seen, throughBinding);
  }
  if (expression.type !== "Identifier") return false;
  const def = definition(source, expression);
  if (def?.type === "Parameter") return def.node === fn && !derivedBinding(def);
  if (def?.type === "Variable" && def.parent.kind === "const") {
    if (derivedBinding(def)) return false;
    if (enclosingFunction(source, def.node) !== fn) return false;
    return dependencyOrigin(context, def.node.init, fn, seen, true);
  }
  return false;
}

const noEffectDerivedDependencies = rule(
  "effect の依存配列には props、state、安定した hook の戻り値かその要素を直接指定してください。",
  (context) => {
    const source = context.sourceCode;
    return {
      CallExpression(node) {
        if (!effects.has(reactAPI(source, node.callee) ?? "") || node.arguments.length < 2) return;
        const deps = unwrap(node.arguments[1]);
        if (deps.type !== "ArrayExpression") {
          context.report({ node: deps, messageId: "violation" });
          return;
        }
        const fn = enclosingFunction(source, node);
        for (const dep of deps.elements) {
          if (!dep || !dependencyOrigin(context, dep, fn)) {
            context.report({ node: dep ?? deps, messageId: "violation" });
          }
        }
      },
    };
  },
);

function isPrimitive(context: Context, expression: Node) {
  expression = unwrap(expression);
  if (expression.type === "Literal") return !("regex" in expression && expression.regex);
  if (expression.type === "TemplateLiteral") return true;
  if (
    expression.type === "UnaryExpression" &&
    ["+", "-", "~", "!", "typeof", "void", "delete"].includes(expression.operator)
  )
    return true;
  if (expression.type === "BinaryExpression") return true;
  const type = expressionType(context, expression);
  if (!type) return false;
  const primitive =
    ts.TypeFlags.StringLike |
    ts.TypeFlags.NumberLike |
    ts.TypeFlags.BooleanLike |
    ts.TypeFlags.BigIntLike |
    ts.TypeFlags.ESSymbolLike |
    ts.TypeFlags.Null |
    ts.TypeFlags.Undefined |
    ts.TypeFlags.Void |
    ts.TypeFlags.Never;
  return (type.isUnion() ? type.types : [type]).every((part) => (part.flags & primitive) !== 0);
}

function existingOrPrimitive(
  context: Context,
  expression: MaybeNode,
  callback: FunctionNode,
  seen = new Set<Node>(),
): boolean {
  expression = unwrap(expression);
  if (!expression || seen.has(expression)) return false;
  seen.add(expression);
  if (isPrimitive(context, expression)) return true;
  if (expression.type === "Identifier") {
    const def = definition(context.sourceCode, expression);
    if (def?.type === "Variable" && enclosingFunction(context.sourceCode, def.node) === callback) {
      return !derivedBinding(def) && existingOrPrimitive(context, def.node.init, callback, seen);
    }
    if (
      def?.type === "FunctionName" &&
      enclosingFunction(context.sourceCode, def.node) === callback
    )
      return false;
    return true;
  }
  if (expression.type === "MemberExpression") {
    return existingOrPrimitive(context, expression.object, callback, seen);
  }
  if (expression.type === "ConditionalExpression" || expression.type === "LogicalExpression") {
    return (
      existingOrPrimitive(
        context,
        expression.type === "ConditionalExpression" ? expression.consequent : expression.left,
        callback,
        new Set(seen),
      ) &&
      existingOrPrimitive(
        context,
        expression.type === "ConditionalExpression" ? expression.alternate : expression.right,
        callback,
        new Set(seen),
      )
    );
  }
  // A read from an existing Map/Array selects an existing value; arbitrary
  // reference-returning calls may allocate and are moved to the Item.
  if (expression.type === "CallExpression" && expression.callee.type === "MemberExpression") {
    const { callee } = expression;
    const type = expressionType(context, callee.object);
    const name = type?.getSymbol()?.name;
    const method = propertyName(callee);
    if (
      (["Map", "ReadonlyMap"].includes(name ?? "") && method === "get") ||
      (["Array", "ReadonlyArray"].includes(name ?? "") &&
        ["at", "find", "findLast"].includes(method ?? ""))
    ) {
      return existingOrPrimitive(context, callee.object, callback, seen);
    }
  }
  return false;
}

const noUnstableJsxMapProps = rule(
  "map では単一の JSX 要素を返し、新しいオブジェクトや関数を作る処理は子コンポーネントに移してください。",
  (context) => {
    const source = context.sourceCode;
    const report = (node: Node) => context.report({ node, messageId: "violation" });
    function checkReturn(expression: MaybeNode, callback: FunctionNode, seen = new Set<Node>()) {
      expression = unwrap(expression);
      if (!expression || seen.has(expression)) return;
      seen.add(expression);
      if (expression.type === "Identifier") {
        const def = definition(source, expression);
        if (def?.type === "Variable" && enclosingFunction(source, def.node) === callback) {
          checkReturn(def.node.init, callback, seen);
        }
        return;
      }
      if (expression.type === "ConditionalExpression") {
        checkReturn(expression.consequent, callback, seen);
        checkReturn(expression.alternate, callback, seen);
        return;
      }
      if (expression.type === "LogicalExpression") {
        checkReturn(expression.left, callback, seen);
        checkReturn(expression.right, callback, seen);
        return;
      }
      if (expression.type === "JSXFragment") {
        report(expression);
        return;
      }
      if (expression.type !== "JSXElement") {
        // Detect JSX embedded in arrays, object expressions, etc.
        walk(
          source,
          expression,
          (node) => {
            if (["JSXElement", "JSXFragment"].includes(node.type)) report(node);
          },
          true,
        );
        return;
      }
      walk(source, expression, (node) => {
        if (node !== expression && ["JSXElement", "JSXFragment"].includes(node.type)) report(node);
      });
      const opening = expression.openingElement;
      const custom = opening.name.type !== "JSXIdentifier" || componentName(opening.name.name);
      if (!custom) return;
      for (const attr of opening.attributes) {
        const value =
          attr.type === "JSXSpreadAttribute"
            ? attr.argument
            : attr.value?.type === "JSXExpressionContainer"
              ? attr.value.expression
              : undefined;
        if (
          value &&
          !["JSXElement", "JSXFragment"].includes(value.type) &&
          !existingOrPrimitive(context, value, callback)
        )
          report(attr);
      }
      for (const child of expression.children) {
        if (
          child.type === "JSXExpressionContainer" &&
          child.expression.type !== "JSXEmptyExpression" &&
          !["JSXElement", "JSXFragment"].includes(child.expression.type) &&
          !existingOrPrimitive(context, child.expression, callback)
        )
          report(child);
      }
    }
    return {
      CallExpression(node) {
        if (node.callee.type !== "MemberExpression" || propertyName(node.callee) !== "map") return;
        let callback: MaybeNode = unwrap(node.arguments[0]);
        if (callback?.type === "Identifier") {
          const def = definition(source, callback);
          callback =
            def?.type === "FunctionName"
              ? def.node
              : def?.type === "Variable"
                ? unwrap(def.node.init)
                : undefined;
        }
        if (!isFunction(callback)) return;
        if (callback.body.type !== "BlockStatement") checkReturn(callback.body, callback);
        else
          walk(
            source,
            callback.body,
            (child) => {
              if (child.type === "ReturnStatement") checkReturn(child.argument, callback);
            },
            true,
          );
      },
    };
  },
);

export const rules = {
  "no-manual-memoization": noManualMemoization,
  "no-compiler-opt-out": noCompilerOptOut,
  "no-effect-derived-dependencies": noEffectDerivedDependencies,
  "no-unstable-jsx-map-props": noUnstableJsxMapProps,
  "no-lint-suppression": noLintSuppression,
};
