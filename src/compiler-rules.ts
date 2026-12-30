import { reactAPI } from "./ast.js";
import { dirname } from "node:path";
import { findProject } from "./project.js";
import type { CreateRule } from "@oxlint/plugins";
import { perText } from "./per-text.js";
import { lintSource } from "./compile.js";

// Rule names of eslint-plugin-react-hooks for the Compiler's categories.
const categories = {
  "capitalized-calls": "CapitalizedCalls",
  config: "Config",
  "error-boundaries": "ErrorBoundaries",
  "exhaustive-effect-dependencies": "EffectExhaustiveDependencies",
  gating: "Gating",
  globals: "Globals",
  hooks: "Hooks",
  immutability: "Immutability",
  "incompatible-library": "IncompatibleLibrary",
  invariant: "Invariant",
  "memo-dependencies": "MemoDependencies",
  "no-deriving-state-in-effects": "EffectDerivationsOfState",
  "preserve-manual-memoization": "PreserveManualMemo",
  purity: "Purity",
  refs: "Refs",
  "rule-suppression": "Suppression",
  "set-state-in-effect": "EffectSetState",
  "set-state-in-render": "RenderSetState",
  "static-components": "StaticComponents",
  syntax: "Syntax",
  todo: "Todo",
  "unsupported-syntax": "UnsupportedSyntax",
  "use-memo": "UseMemo",
  "void-use-memo": "VoidUseMemo",
};
// Keep the upstream Effect checks, including useImperativeHandle and custom
// hooks. In selective mode only the Compiler checks manual memo dependencies.
function exhaustiveDeps(upstream: CreateRule): CreateRule {
  return {
    meta: upstream.meta,
    create(context) {
      if (findProject(dirname(context.filename))?.manualMemoization !== "selective")
        return upstream.create(context);
      const visitors = upstream.create(context);
      const visit = visitors.CallExpression;
      if (!visit || Object.keys(visitors).length !== 1)
        throw new Error(
          "Review the exhaustive-deps visitor before updating eslint-plugin-react-hooks",
        );
      return {
        CallExpression(node) {
          const c = node.callee;
          const name =
            reactAPI(context.sourceCode, c) ??
            (c.type === "Identifier"
              ? c.name
              : c.type === "MemberExpression" &&
                  !c.computed &&
                  c.object.type === "Identifier" &&
                  c.object.name === "React" &&
                  c.property.type === "Identifier"
                ? c.property.name
                : undefined);
          if (name === "useMemo" || name === "useCallback") return;
          // Upstream recognizes unaliased useEffect/useLayoutEffect and
          // React.*. Normalize imported aliases and useInsertionEffect only
          // for callback lookup. Preserve the real arguments and ranges.
          if (name && /^use(Effect|LayoutEffect|InsertionEffect|ImperativeHandle)$/.test(name)) {
            const canonical = name === "useInsertionEffect" ? "useEffect" : name;
            if (c.type !== "Identifier" || c.name !== canonical)
              return visit({
                ...node,
                callee: {
                  type: "Identifier",
                  name: canonical,
                  start: c.start,
                  end: c.end,
                  loc: c.loc,
                  range: c.range,
                  parent: node,
                },
              });
          }
          visit(node);
        },
      };
    },
  };
}

const diagnostics = perText((filename, text) => lintSource(filename, text));

function compilerRule(category: string): CreateRule {
  return {
    meta: { type: "problem", schema: [] },
    create(context) {
      return {
        Program(node) {
          for (const diagnostic of diagnostics(context)) {
            if (diagnostic.category !== category) continue;
            context.report({
              node,
              loc: diagnostic.loc ?? node.loc.start,
              message: diagnostic.message,
            });
          }
        },
      };
    },
  };
}

/** The plugin's rules, with the Compiler ones reported by the build's Compiler. */
export function compilerRules(hooks: typeof import("eslint-plugin-react-hooks")) {
  const rules: Record<string, CreateRule> = {
    // These two ESLint rules run through Oxlint’s compatibility API.
    "rules-of-hooks": hooks.rules["rules-of-hooks"] as unknown as CreateRule,
    "exhaustive-deps": exhaustiveDeps(hooks.rules["exhaustive-deps"] as unknown as CreateRule),
    ...Object.fromEntries(
      Object.entries(categories).map(([name, category]) => [name, compilerRule(category)]),
    ),
  };
  // Fail when a plugin update recommends a rule this list doesn't know.
  for (const name of Object.keys(hooks.configs.recommended.rules)) {
    if (!rules[name.replace("react-hooks/", "")])
      throw new Error(`No React Compiler category for ${name}`);
  }
  return rules;
}
