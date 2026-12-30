import { dirname } from "node:path";
import { findProject } from "./project.js";
import type { SourceCode, Scope, CreateRule, ESTree } from "@oxlint/plugins";
import { repairPlan } from "./memo-lint/rules.js";
import { fixFirst, withRepair } from "./repair.js";
import type { Node, MaybeNode } from "./ast.js";
import {
  hookName,
  isFunction,
  propertyName,
  reactNamespace,
  reactReference,
  unwrap,
  walk,
} from "./ast.js";

function moduleBinding(source: SourceCode, id: Node & { name: string }) {
  for (let scope: Scope | null = source.getScope(id); scope; scope = scope.upper) {
    if (scope.set.get(id.name)?.defs.length)
      return scope.type === "module" || scope.type === "global";
  }
  return undefined;
}

// A memo with fixed dependencies may be keeping an instance alive for the
// entire mount. Distinguish imported factories from globals such as Math.max.
function lifetimeInitializer(source: SourceCode, call: ESTree.CallExpression) {
  const [init, deps] = call.arguments.map(unwrap);
  if (!isFunction(init) || deps?.type !== "ArrayExpression") return;
  function constant(expr: MaybeNode): boolean {
    const node = unwrap(expr);
    if (node?.type === "Literal") return true;
    if (node?.type === "Identifier") return moduleBinding(source, node) !== false;
    return node?.type === "MemberExpression" && !node.computed && constant(node.object);
  }
  if (!deps.elements.every(constant)) return;
  let value: MaybeNode = init.body;
  if (value.type === "BlockStatement") {
    let returned: MaybeNode;
    walk(
      source,
      value,
      (node) => {
        if (node.type === "ReturnStatement") returned ??= node.argument;
      },
      true,
    );
    value = returned;
  }
  value = unwrap(value);
  if (value?.type === "NewExpression") return value.callee;
  if (value?.type !== "CallExpression") return;
  let root = unwrap(value.callee);
  if (hookName(root.type === "Identifier" ? root.name : propertyName(root))) return;
  while (root.type === "MemberExpression") root = unwrap(root.object);
  if (root.type === "Identifier" && moduleBinding(source, root)) return value.callee;
}

function hasComparator(call: ESTree.CallExpression) {
  const cmp = unwrap(call.arguments[1]);
  if (!cmp || (cmp.type === "Literal" && cmp.value === null)) return false;
  if (cmp.type === "Identifier" && cmp.name === "undefined") return false;
  return !(cmp.type === "UnaryExpression" && cmp.operator === "void");
}

export const noManualMemoization: CreateRule = {
  meta: {
    type: "problem",
    schema: [],
    fixable: "code",
    messages: {
      violation: withRepair(
        "no-manual-memoization",
        "React の `{{name}}` を外し、メモ化は React Compiler に任せてください。",
      ),
      lifetime: withRepair(
        "no-manual-memoization",
        "`useMemo` のキャッシュが破棄されると、`{{factory}}` で作った値も作り直されます。マウント中保持する値は `useState` の初期化関数で作ってください。",
      ),
      comparator: withRepair(
        "no-manual-memoization",
        "`React.memo` に独自の比較関数があります。再描画の条件が変わる可能性があるため、どの props をどう比較しているか確認してから `memo` を外してください。",
      ),
    },
  },
  create(context) {
    const source = context.sourceCode;
    const selective = findProject(dirname(context.filename))?.manualMemoization === "selective";
    const manual = new Set(selective ? ["memo"] : ["useMemo", "useCallback", "memo"]);
    const references = new Map<Node, string>();
    const called = new Set<Node>();
    function remember(node: Node, name?: string) {
      if (name && manual.has(name)) references.set(node, name);
    }
    function report(node: Node, name: string) {
      context.report({ node, messageId: "violation", data: { name } });
    }
    return {
      ImportSpecifier(node) {
        if (node.parent.type === "ImportDeclaration" && node.parent.source.value === "react")
          remember(
            node,
            node.imported.type === "Identifier" ? node.imported.name : node.imported.value,
          );
      },
      ExportSpecifier(node) {
        if (node.parent.type === "ExportNamedDeclaration" && node.parent.source?.value === "react")
          remember(node, node.local.type === "Identifier" ? node.local.name : node.local.value);
      },
      MemberExpression(node) {
        if (manual.has(propertyName(node) ?? "") && reactNamespace(source, node.object))
          remember(node, propertyName(node));
      },
      VariableDeclarator(node) {
        if (node.id.type === "ObjectPattern" && reactNamespace(source, node.init)) {
          for (const prop of node.id.properties) remember(prop, propertyName(prop));
        }
      },
      CallExpression(call) {
        const ref = reactReference(source, call.callee);
        if (!ref?.name || !manual.has(ref.name)) return;
        called.add(ref.node);
        const node = call.callee;
        if (ref.name !== "memo") {
          // In forbid, attach a verified removal to the ban itself. There
          // is no separate redundant-memo diagnostic for the same call.
          const edit = repairPlan(context)?.edit;
          const { line, column } = call.loc.start;
          if (edit?.kind === "remove" && edit.loc.line === line && edit.loc.column === column)
            return context.report({
              node,
              message: withRepair("no-manual-memoization", fixFirst + "\n" + edit.message),
              fix: (fixer) => fixer.replaceTextRange([0, source.text.length], edit.source),
            });
        }
        if (ref.name === "useMemo") {
          const factory = lifetimeInitializer(source, call);
          if (factory)
            return context.report({
              node,
              messageId: "lifetime",
              data: { factory: source.getText(factory) },
            });
        }
        if (ref.name === "memo" && hasComparator(call))
          return context.report({ node, messageId: "comparator" });
        report(node, ref.name);
      },
      // Report unused imports, re-exports and indirect references only when
      // there is no call site where we can give more specific advice.
      "Program:exit"() {
        for (const [node, name] of references) if (!called.has(node)) report(node, name);
      },
    };
  },
};
