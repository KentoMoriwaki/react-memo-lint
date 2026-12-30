import type { Context, CreateRule, Definition } from "@oxlint/plugins";
import type { Node, MaybeNode, FunctionNode } from "./ast.js";
import { expressionTypes } from "./types.js";
import { withRepair, type RepairRule } from "./repair.js";
import { suppressesReact } from "./suppression.js";
import { TypeFlags } from "typescript/sync";
import {
  componentName,
  definition,
  enclosingFunction,
  isFunction,
  propertyName,
  unwrap,
  walk,
} from "./ast.js";

import { noManualMemoization } from "./no-manual-memoization.js";

function rule(name: RepairRule, message: string, create: CreateRule["create"]): CreateRule {
  return {
    meta: { type: "problem", schema: [], messages: { violation: withRepair(name, message) } },
    create,
  };
}

const noCompilerOptOut = rule(
  "no-compiler-opt-out",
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
  "no-lint-suppression",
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

type TypeOf = ReturnType<typeof expressionTypes>;

function isPrimitive(typeOf: TypeOf, expression: Node) {
  expression = unwrap(expression);
  if (expression.type === "Literal") return !("regex" in expression && expression.regex);
  if (expression.type === "TemplateLiteral") return true;
  if (
    expression.type === "UnaryExpression" &&
    ["+", "-", "~", "!", "typeof", "void", "delete"].includes(expression.operator)
  )
    return true;
  if (expression.type === "BinaryExpression") return true;
  const type = typeOf(expression);
  if (!type) return false;
  const primitive =
    TypeFlags.StringLike |
    TypeFlags.NumberLike |
    TypeFlags.BooleanLike |
    TypeFlags.BigIntLike |
    TypeFlags.ESSymbolLike |
    TypeFlags.Null |
    TypeFlags.Undefined |
    TypeFlags.Void |
    TypeFlags.Never;
  return (type.isUnionType() ? type.getTypes() : [type]).every(
    (part) => (part.flags & primitive) !== 0,
  );
}

function existingOrPrimitive(
  context: Context,
  typeOf: TypeOf,
  expression: MaybeNode,
  callback: FunctionNode,
  seen = new Set<Node>(),
): boolean {
  expression = unwrap(expression);
  if (!expression || seen.has(expression)) return false;
  seen.add(expression);
  if (isPrimitive(typeOf, expression)) return true;
  if (expression.type === "Identifier") {
    const def = definition(context.sourceCode, expression);
    if (def?.type === "Variable" && enclosingFunction(context.sourceCode, def.node) === callback) {
      return (
        !derivedBinding(def) && existingOrPrimitive(context, typeOf, def.node.init, callback, seen)
      );
    }
    if (
      def?.type === "FunctionName" &&
      enclosingFunction(context.sourceCode, def.node) === callback
    )
      return false;
    return true;
  }
  if (expression.type === "MemberExpression") {
    return existingOrPrimitive(context, typeOf, expression.object, callback, seen);
  }
  if (expression.type === "ConditionalExpression" || expression.type === "LogicalExpression") {
    return (
      existingOrPrimitive(
        context,
        typeOf,
        expression.type === "ConditionalExpression" ? expression.consequent : expression.left,
        callback,
        new Set(seen),
      ) &&
      existingOrPrimitive(
        context,
        typeOf,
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
    const type = typeOf(callee.object);
    const name = type?.getSymbol()?.name;
    const method = propertyName(callee);
    if (
      (["Map", "ReadonlyMap"].includes(name ?? "") && method === "get") ||
      (["Array", "ReadonlyArray"].includes(name ?? "") &&
        ["at", "find", "findLast"].includes(method ?? ""))
    ) {
      return existingOrPrimitive(context, typeOf, callee.object, callback, seen);
    }
  }
  return false;
}

const noUnstableJsxMapProps = rule(
  "no-unstable-jsx-map-props",
  "map では単一の JSX 要素を返し、新しいオブジェクトや関数を作る処理は子コンポーネントに移してください。",
  (context) => {
    const source = context.sourceCode;
    const report = (node: Node) => context.report({ node, messageId: "violation" });
    const props: { node: Node; value: Node; callback: FunctionNode }[] = [];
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
        if (value && !["JSXElement", "JSXFragment"].includes(value.type))
          props.push({ node: attr, value: unwrap(value), callback });
      }
      for (const child of expression.children) {
        if (
          child.type === "JSXExpressionContainer" &&
          child.expression.type !== "JSXEmptyExpression" &&
          !["JSXElement", "JSXFragment"].includes(child.expression.type)
        )
          props.push({ node: child, value: unwrap(child.expression), callback });
      }
    }
    return {
      "Program:exit"() {
        if (!props.length) return;
        const typeOf = expressionTypes(
          context,
          props.map((prop) => prop.value),
        );
        for (const { node, value, callback } of props) {
          if (!existingOrPrimitive(context, typeOf, value, callback)) report(node);
        }
      },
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
  "no-unstable-jsx-map-props": noUnstableJsxMapProps,
  "no-lint-suppression": noLintSuppression,
};
