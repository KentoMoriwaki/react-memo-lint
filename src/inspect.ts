import type { SourceMapPayload } from "node:module";
import type { Binding, NodePath } from "@babel/traverse";
import type * as t from "@babel/types";
import type { Compilation, CompilerEvent, Position } from "./compile.js";
import type { Finding } from "./memo-lint/memo-lint.js";
import { SourceMap } from "node:module";
import { parseSync, traverse } from "@babel/core";
import { hookName } from "./ast.js";
import { parserPluginsFor } from "./memo-lint/detector.js";

type Fn = NodePath<t.Function>;
type Success = Extract<CompilerEvent, { kind: "CompileSuccess" }>;
interface Row {
  endLine: number;
  guardId: number | null;
  unit: "value" | "function" | "jsx" | "return" | "conditional" | "expression";
  inputs: (string | number)[];
  comparisonCount: number;
  initialOnly: boolean;
  start: number;
  condition: string | null;
  name: string;
  line: number;
  kind: "cache" | "hook" | "read";
  deps: string[];
  source: string;
  generated: string;
}

export class InspectionError extends Error {}

export function parse(filename: string, source: string) {
  return parseSync(source, {
    filename,
    babelrc: false,
    configFile: false,
    parserOpts: { plugins: parserPluginsFor(filename) },
  })!;
}

/** The identifier a function is declared with, or assigned to. */
export function nameOf(path: Fn) {
  if ("id" in path.node && path.node.id) return path.node.id;
  const { parent } = path;
  return parent.type === "VariableDeclarator" && parent.id.type === "Identifier"
    ? parent.id
    : undefined;
}

// Parse the generated code, but locate its nodes in the original source. A
// node the Compiler made up has no location.
export function parseCompiled(filename: string, source: string, { code, map }: Compilation) {
  if (code === undefined || !map)
    throw new InspectionError("変換結果またはソースマップがありません。");
  const ast = parse(filename, code);
  // Node accepts maps without file and sourceRoot, though its types require both.
  const sourceMap = new SourceMap(map as SourceMapPayload);
  const lineStarts = [0];
  for (const match of source.matchAll(/\r\n|\n/g)) lineStarts.push(match.index + match[0].length);
  function original({ line, column }: Position) {
    const entry = sourceMap.findEntry(line - 1, column);
    if (
      !("originalSource" in entry) ||
      entry.originalSource === undefined ||
      entry.generatedLine !== line - 1 ||
      entry.generatedColumn !== column
    )
      return;
    return {
      line: entry.originalLine + 1,
      column: entry.originalColumn,
      index: lineStarts[entry.originalLine] + entry.originalColumn,
    };
  }
  function locate(path: NodePath) {
    const { node } = path;
    // The source map has the name of a JSX tag, not its "<".
    if (node.type === "JSXOpeningElement") {
      const name = original(node.name.loc!.start);
      return name && { ...name, column: name.column - 1, index: name.index - 1 };
    }
    const start = original(node.loc!.start);
    if (start) return start;
    // { error } becomes { error: error_0 } when the name is taken.
    if (path.key === "value" && path.parentPath?.isObjectProperty())
      return path.parentPath.node.key.loc?.start;
    if (path.key !== "id" || !path.parentPath?.isVariableDeclarator()) return;
    // A parameter with a default becomes a declaration of its own, and the
    // source map has the parameter's position on the declaration.
    const declaration = path.parentPath.parent.loc?.start;
    if (
      declaration &&
      node.type === "Identifier" &&
      source.startsWith(node.name, declaration.index)
    )
      return declaration;
  }
  traverse(ast, {
    enter(path) {
      const start = path.node.loc && locate(path);
      path.node.loc = start && { ...path.node.loc!, start, end: start };
    },
  });
  return ast;
}

// Match the cache tests emitted by the pinned Compiler. Only generated tests
// against this function's cache count. A user-written if is not a cache guard.
function cacheTest(test: NodePath, cache: string): NodePath[] | undefined {
  if (test.isLogicalExpression({ operator: "||" })) {
    const a = cacheTest(test.get("left"), cache),
      b = cacheTest(test.get("right"), cache);
    if (a && b) return [...a, ...b];
  }
  if (!test.isBinaryExpression()) return;
  const left = test.node.left;
  if (
    left.type !== "MemberExpression" ||
    !left.computed ||
    left.object.type !== "Identifier" ||
    left.object.name !== cache
  )
    return;
  if (test.node.operator === "!==") return [test.get("right")];
  if (
    test.node.operator === "===" &&
    test.node.right.type === "CallExpression" &&
    test.node.right.arguments[0]?.type === "StringLiteral" &&
    test.node.right.arguments[0].value === "react.memo_cache_sentinel"
  )
    return [];
}

// A generated temporary often feeds a named declaration just outside the
// guard. Match by Babel binding identity, since sibling blocks can reuse t1.
function cacheBlocks(compiled: Fn, success: Success) {
  const guards = new Map<NodePath, NodePath[]>(),
    producers = new Map<Binding, { guard: NodePath; statement: NodePath }>();
  const first =
    compiled.node.body.type === "BlockStatement" ? compiled.node.body.body[0] : undefined;
  const id = first?.type === "VariableDeclaration" ? first.declarations[0]?.id : undefined;
  const cache = id?.type === "Identifier" ? id.name : undefined;
  function assignmentTarget(stmt: NodePath) {
    if (!stmt.isExpressionStatement()) return;
    const expr = stmt.get("expression");
    if (expr.isAssignmentExpression() && expr.node.left.type === "Identifier")
      return expr.scope.getBinding(expr.node.left.name);
  }
  compiled.traverse({
    Function(p) {
      p.skip();
    },
    IfStatement(path) {
      if (!cache || path.node.loc) return;
      const tests = cacheTest(path.get("test"), cache);
      if (!tests) return;
      guards.set(path, tests);
      const consequent = path.get("consequent"),
        alternate = path.get("alternate");
      if (!consequent.isBlockStatement() || !alternate.isBlockStatement())
        throw new InspectionError("キャッシュ条件の形式を確認してください。");
      for (const stmt of consequent.get("body")) {
        const binding = assignmentTarget(stmt);
        if (binding) producers.set(binding, { guard: path, statement: stmt });
      }
      // Branches may assign a result in several places. The cache hit
      // still restores that binding from a single slot.
      for (const stmt of alternate.get("body")) {
        const binding = assignmentTarget(stmt);
        if (binding && !producers.has(binding))
          producers.set(binding, {
            guard: path,
            statement: path.get("consequent"),
          });
      }
    },
  });
  // Every slot the Compiler allocated must belong to a guard found above.
  const slots = new Set<number>();
  compiled.traverse({
    MemberExpression(path) {
      const { object, property, computed } = path.node;
      if (
        computed &&
        object.type === "Identifier" &&
        object.name === cache &&
        property.type === "NumericLiteral" &&
        path.findParent((parent) => guards.has(parent))
      )
        slots.add(property.value);
    },
  });
  if (slots.size !== success.memoSlots)
    throw new InspectionError(
      "キャッシュ条件の形式を確認してください。検出 " +
        slots.size +
        " / Compiler " +
        success.memoSlots,
    );
  return { guards, producers };
}

function readNames(
  expression: NodePath<t.Node | null | undefined>,
  fn: Fn,
  resolve: (ref: NodePath) => string[] = (ref) => [ref.toString()],
) {
  const names = new Set<string>();
  function add(p: NodePath<t.Identifier | t.JSXIdentifier>) {
    if (p.scope.getBinding(p.node.name)?.scope.getFunctionParent() !== fn.scope) return;
    let ref: NodePath = p;
    while (
      (ref.parentPath?.isMemberExpression() || ref.parentPath?.isOptionalMemberExpression()) &&
      ref.key === "object" &&
      !ref.parentPath.node.computed
    )
      ref = ref.parentPath;
    for (const name of resolve(ref)) names.add(name);
  }
  if (expression.isIdentifier()) add(expression);
  else expression.traverse({ ReferencedIdentifier: add });
  return [...names];
}

export function inspect(
  fn: Fn,
  compiled: Fn,
  success: Success,
  {
    intrinsicJsx = false,
    expressions = false,
    renderCalls,
    includeCovered = false,
    includeCode = true,
  }: {
    intrinsicJsx?: boolean;
    expressions?: boolean;
    renderCalls?: Map<number, string[]>;
    includeCovered?: boolean;
    includeCode?: boolean;
  } = {},
) {
  const { guards, producers } = cacheBlocks(compiled, success);
  const sourceExpressions = new Map<string, NodePath<t.Expression>>();
  const comparedResults = new Map<number, NodePath>();
  const original = new Map<number, { name: string; path: NodePath }>(),
    returns = new Map<number, NodePath>(),
    tags = new Map<number, NodePath<t.JSXOpeningElement>>();
  const names = new Map(
    Object.values(fn.scope.bindings).map((b) => [b.identifier.start!, b.identifier.name]),
  );
  function recordBinding(id: t.Identifier, path: NodePath) {
    names.set(id.start!, id.name);
    original.set(id.start!, { name: id.name, path });
  }
  if (!fn.get("body").isBlockStatement()) returns.set(fn.node.body.start!, fn.get("body"));
  fn.traverse({
    Function(p) {
      // The Compiler maps the generated variable back to the declaration's name.
      if (p.isFunctionDeclaration() && p.node.id) recordBinding(p.node.id, p);
      p.skip();
    },
    VariableDeclarator(p) {
      for (const id of Object.values(p.getBindingIdentifiers())) recordBinding(id, p);
    },
    ReturnStatement(p) {
      returns.set(p.node.start!, p);
    },
  });
  // Include nested functions here: a callback can itself be cached.
  fn.traverse({
    Expression(p) {
      if (!expressions || p.node.start == null) return;
      // Keep the outer expression when e.g. a + b and a + b === c share a start.
      const key = p.node.type + ":" + p.node.start;
      if (!sourceExpressions.has(key)) sourceExpressions.set(key, p);
    },
    JSXOpeningElement(p) {
      tags.set(p.node.start!, p);
    },
  });
  function originalName(binding?: Binding) {
    const loc = binding?.identifier.loc;
    return loc ? names.get(loc.start.index) : undefined;
  }
  // Expand generated dependency temporaries through their own cache tests.
  // Never interpret an identifier such as a user-defined "t1" by spelling.
  function dependencies(test: NodePath, seen = new Set<Binding>()): string[] {
    let root = test;
    while (root.isMemberExpression() || root.isOptionalMemberExpression())
      root = root.get("object") as NodePath;
    if (!root.isIdentifier()) return [test.toString()];
    const binding = root.scope.getBinding(root.node.name);
    if (!binding || seen.has(binding)) return [test.toString()];
    const producer = producers.get(binding);
    const name = originalName(binding);
    if (name) return [name + test.toString().slice(root.node.name.length)];
    const next = new Set([...seen, binding]);
    if (!producer) {
      if (binding.path.isVariableDeclarator() && binding.path.node.init)
        return readNames(binding.path.get("init"), compiled, (ref) => dependencies(ref, next));
      return [test.toString()];
    }
    return guards.get(producer.guard)!.flatMap((dep) => dependencies(dep, next));
  }
  // A generated temporary can alias a cached result or hold an expression
  // evaluated before the guard. Only deps should expand it into its dependencies.
  function comparisonInputs(test: NodePath, seen = new Set<Binding>()): (string | number)[] {
    if (!test.isIdentifier()) return dependencies(test);
    const binding = test.scope.getBinding(test.node.name);
    if (!binding || originalName(binding) || seen.has(binding)) return dependencies(test);
    const producer = producers.get(binding);
    const id = producer?.guard.node.start;
    if (producer && id != null) {
      if (expressions) comparedResults.set(id, producer.statement);
      return [id];
    }
    if (!binding.path.isVariableDeclarator()) return dependencies(test);
    const init = binding.path.get("init");
    if (!init.node) return dependencies(test);
    if (init.isIdentifier()) return comparisonInputs(init, seen.add(binding));
    if (init.isCallExpression() && init.get("callee").isIdentifier())
      return [init.get("callee").toString() + "(…)"];
    // Oxc often maps the declaration to the original expression.
    const start = init.node.loc?.start ?? binding.path.parent.loc?.start;
    const expression = start && sourceExpressions.get(init.node.type + ":" + start.index);
    return [(expression ?? init).toString()];
  }
  // A single guard can cover many bindings, render calls and JSX sites.
  const comparisons = new Map<NodePath, Pick<Row, "deps" | "condition">>();
  function comparison(guard: NodePath) {
    const cached = comparisons.get(guard);
    if (cached) return cached;
    const tests = guards.get(guard)!;
    const result = {
      deps: tests.flatMap((test) => dependencies(test)),
      condition: includeCode && guard.isIfStatement() ? guard.get("test").toString() : null,
    };
    comparisons.set(guard, result);
    return result;
  }
  const rows: Row[] = [];
  function add(
    name: string,
    location: t.SourceLocation,
    originalPath: NodePath,
    path: NodePath,
    alias?: NodePath | null,
    site = path,
  ) {
    const source = !includeCode
      ? ""
      : originalPath.isVariableDeclarator()
        ? originalPath.parentPath.toString()
        : originalPath?.toString();
    const input = originalPath?.isVariableDeclarator()
      ? originalPath.get("init")
      : originalPath?.isReturnStatement()
        ? originalPath.get("argument")
        : originalPath;
    const guard = site.findParent((p) => guards.has(p));
    const tests = guard && guards.get(guard);
    const hook =
      !guard &&
      input?.isCallExpression() &&
      hookName(input.get("callee").toString().split(".").at(-1));
    const kind = guard ? "cache" : hook ? "hook" : "read";
    const { deps, condition } = guard
      ? comparison(guard)
      : { deps: input?.node ? readNames(input, fn) : [], condition: null };
    // Keep the visit order for guards with several output assignments.
    // comparisonInputs records the last producer encountered for each guard.
    const inputs = tests?.flatMap((test) => comparisonInputs(test)) ?? [];
    const generated = includeCode
      ? [condition && "if (" + condition + ")", path.toString(), alias?.toString()]
          .filter(Boolean)
          .join("\n")
      : "";
    const span = originalPath.isJSXOpeningElement() ? originalPath.parentPath : originalPath;
    rows.push({
      guardId: guard?.node.start ?? null,
      inputs: [...new Set(inputs)],
      comparisonCount: tests?.length ?? 0,
      initialOnly: tests?.length === 0,
      endLine: span.node.loc?.end.line ?? location.start.line,
      unit: input?.isFunction()
        ? "function"
        : originalPath.isJSXOpeningElement() || originalPath.isJSXFragment()
          ? "jsx"
          : name === "return"
            ? "return"
            : originalPath.isConditionalExpression()
              ? "conditional"
              : originalPath.isExpression()
                ? "expression"
                : "value",
      start: location.start.index,
      condition,
      name,
      line: location.start.line,
      kind,
      deps: [...new Set(deps)].sort(),
      source,
      generated,
    });
  }
  function definition(
    name: string,
    loc: t.SourceLocation,
    source: NodePath,
    statement: NodePath,
    value: NodePath<t.Node | null | undefined> | null | undefined,
    binding?: Binding,
  ) {
    const from = value?.isIdentifier() ? value.scope.getBinding(value.node.name) : binding;
    let producer = from && producers.get(from);
    // An outer cache can export a value already cached inside it:
    // if (...) { if (...) { t = makeHandler(...) } ...; handler = t; ... }
    // Follow only generated temporaries produced inside this guard.
    while (producer?.statement.isExpressionStatement()) {
      const assignment = producer.statement.get("expression");
      if (!assignment.isAssignmentExpression({ operator: "=" })) break;
      const rhs = assignment.get("right");
      if (!rhs.isIdentifier()) break;
      const temp = rhs.scope.getBinding(rhs.node.name);
      const inner = temp && producers.get(temp);
      if (!inner || originalName(temp) || !producer.guard.isAncestor(inner.guard)) break;
      producer = inner;
    }
    if (producer && (!value || !originalName(from)))
      add(name, loc, source, producer.statement, value && statement);
    else if (value) add(name, loc, source, statement);
  }
  compiled.traverse({
    Function(p) {
      p.skip();
    },
    VariableDeclarator(p) {
      for (const id of Object.values(p.getBindingIdentifiers())) {
        if (!id.loc) continue;
        const info = original.get(id.loc.start.index);
        if (!info) continue;
        definition(
          info.name,
          id.loc,
          info.path,
          p.parentPath,
          p.node.init && p.get("init"),
          p.scope.getBinding(id.name),
        );
      }
    },
    ReturnStatement(p) {
      if (!p.node.argument) return;
      const originalReturn =
        (p.node.loc && returns.get(p.node.loc.start.index)) ??
        (p.node.argument.loc && returns.get(p.node.argument.loc.start.index));
      // Compiler can synthesize a return for its early-return sentinel.
      if (originalReturn?.node.loc)
        definition("return", originalReturn.node.loc, originalReturn, p, p.get("argument"));
    },
  });
  // Report the site that builds JSX, without claiming the child renders.
  function addJSX(path: NodePath<t.JSXOpeningElement>, site: NodePath = path) {
    if (!path.node.loc) return;
    const tag = tags.get(path.node.loc.start.index);
    if (!tag?.node.loc || !site.findParent((parent) => guards.has(parent))) return;
    const name = tag.get("name").toString();
    if (intrinsicJsx || /^[A-Z]/.test(name))
      add("<" + name + ">", tag.node.loc, tag, path, undefined, site);
  }
  // The Compiler moves a closure to a module function that takes the captured
  // values and returns it. Its JSX depends on the call that passes them.
  function outlined(call: NodePath<t.CallExpression>, site: NodePath, seen: Set<Binding>) {
    const { callee } = call.node;
    const binding = callee.type === "Identifier" ? call.scope.getBinding(callee.name) : undefined;
    if (!binding?.path.isFunctionDeclaration() || binding.identifier.loc || seen.has(binding))
      return;
    const next = new Set([...seen, binding]);
    binding.path.traverse({
      JSXOpeningElement: (path) => addJSX(path, site),
      CallExpression: (path) => outlined(path, site, next),
    });
  }
  // When the first operand is a call, Oxc can put its source position
  // on the surrounding assignment or generated declaration instead.
  function callStart(path: NodePath<t.CallExpression>) {
    let expr: NodePath = path;
    while (!expr.node.loc && expr.parentPath) {
      const parent: NodePath = expr.parentPath;
      if (parent.isAssignmentExpression() && expr.key === "right")
        return parent.node.left.loc?.start;
      if (parent.isVariableDeclarator() && expr.key === "init")
        return parent.parentPath.node.loc?.start;
      if (!(
        (parent.isLogicalExpression() && expr.key === "left") ||
        (parent.isConditionalExpression() && expr.key === "test")
      ))
        break;
      expr = parent;
    }
    return expr.node.loc?.start;
  }
  compiled.traverse({
    JSXOpeningElement: (path) => addJSX(path),
    CallExpression(path) {
      outlined(path, path, new Set());
      // A primitive wrapper can run on every render while the original
      // call is still guarded. Keep that evidence separate from bindings.
      if (!renderCalls || path.getFunctionParent() !== compiled) return;
      const start = callStart(path);
      if (!start || !sourceExpressions.has("CallExpression:" + start.index)) return;
      const guard = path.findParent((p) => guards.has(p));
      if (guard) renderCalls.set(start.index, comparison(guard).deps);
    },
  });
  // A guard can cache a whole expression even when its JSX descendants
  // were mapped first. Keep independent guards and disjoint source sites.
  const sites = new Map<number, Row[]>();
  for (const row of rows) {
    if (row.guardId == null) continue;
    const group = sites.get(row.guardId) ?? [];
    group.push(row);
    sites.set(row.guardId, group);
  }
  const covered = new Set<Row>();
  // Oxc often maps the assignment target (not the RHS) to the expression.
  // Adding a row can reveal another producer, so visit the map in insertion order.
  for (const [id, statement] of comparedResults) {
    if (!statement.isExpressionStatement()) continue;
    const assignment = statement.get("expression");
    if (!assignment.isAssignmentExpression({ operator: "=" })) continue;
    const { left, right } = assignment.node;
    const start = right.loc?.start ?? left.loc?.start;
    if (!start) continue;
    const expression = sourceExpressions.get(right.type + ":" + start.index);
    if (!expression?.node.loc) continue;
    const existing = sites.get(id);
    if (existing) {
      if (
        !expression.isConditionalExpression() &&
        !expression.isLogicalExpression() &&
        !expression.isFunction() &&
        !expression.isJSXFragment()
      )
        continue;
      const { start, end } = expression.node.loc;
      const children = existing.filter(
        (row) => row.unit === "jsx" && start.index <= row.start && row.start < end.index,
      );
      if (!children.length) continue;
      for (const child of children) covered.add(child);
    }
    const name = expression.toString().replace(/\s+/g, " ");
    add(
      name.length > 48 ? name.slice(0, 47) + "…" : name,
      expression.node.loc,
      expression,
      statement,
    );
  }
  return rows.filter((row) => includeCovered || !covered.has(row)).sort((a, b) => a.line - b.line);
}

function rootName(name: string) {
  return name.split(/[?.\[]/, 1)[0];
}

// An edge only says a test can invalidate or an input is read. Even when a
// producer runs again, the value it returns may still compare equal.
export function impact(rows: Row[], change: string) {
  const reached = new Set([change]);
  const edges = [];
  for (const input of reached) {
    if (
      rows.filter((r) => r.name === input).length > 1 &&
      !input.startsWith("<") &&
      input !== "return"
    )
      throw new InspectionError("同名の変数を区別できません: " + input);
    for (const row of rows) {
      if (!row.deps.some((d) => d === input || rootName(d) === input)) continue;
      edges.push({ from: input, to: row.name, kind: row.kind, line: row.line });
      reached.add(row.name);
    }
  }
  return edges;
}

// Explain only the affected bindings. A missing source-map match or an
// ambiguous binding must never hide the original Compiler finding.
export function explainDropped(
  filename: string,
  text: string,
  ast: t.File,
  result: Compilation,
  findings: Finding[],
) {
  const compiled = new Map<number, Fn>();
  traverse(parseCompiled(filename, text, result), {
    Function(path) {
      const name = nameOf(path);
      if (name?.loc) compiled.set(name.loc.start.index, path);
      path.skip();
    },
  });
  traverse(ast, {
    Function(fn) {
      const name = nameOf(fn);
      if (name?.start == null) return;
      const generated = compiled.get(name.start);
      if (!generated || nameOf(generated)?.name !== name.name) return;
      const loc = fn.node.loc;
      if (!loc) return;
      const affected = findings.filter(
        (f) =>
          f.function === name.name &&
          f.loc &&
          f.loc.line >= loc.start.line &&
          f.loc.line <= loc.end.line,
      );
      if (!affected.length) return;
      const success = result.events.find(
        (event): event is Success =>
          event.kind === "CompileSuccess" &&
          (event.fnLoc.start.index === fn.node.start ||
            event.fnLoc.start.index === fn.node.body.start),
      );
      if (!success) return;
      let rows;
      try {
        rows = inspect(fn, generated, success);
      } catch (error) {
        if (!(error instanceof InspectionError)) throw error;
        return;
      }
      for (const finding of affected) {
        const { value, unit } = finding.facts ?? {};
        const binding = value?.name ?? unit?.values[0];
        if (!binding) continue;
        const matches = rows.filter((row) => row.name === binding);
        if (matches.length !== 1) continue;
        const [row] = matches;
        const details = [];
        if (row.deps.length) {
          const label = row.kind === "cache" ? "キャッシュの比較条件" : "入力";
          details.push(`\`${binding}\` の${label}は ${row.deps.join("、")} です。`);
        }
        try {
          const edges = impact(rows, binding);
          const uses = edges.slice(0, 4).map(({ from, to, line }) => `${from} → ${to}（L${line}）`);
          if (uses.length)
            details.push(
              `再計算の候補は ${uses.join("、")}${edges.length > 4 ? " ほか" : ""} です。`,
            );
        } catch (error) {
          if (!(error instanceof InspectionError)) throw error;
        }
        if (details.length) finding.message += "\n" + details.join("\n");
      }
    },
  });
}
