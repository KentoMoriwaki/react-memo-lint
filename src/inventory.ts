import type { Project } from "./project.js";
import ts from "typescript";
import { componentName, hookName } from "./ast.js";
import { dirname, resolve } from "node:path";

type Candidate =
  | ts.ArrowFunction
  | ts.FunctionExpression
  | ts.FunctionDeclaration
  | ts.MethodDeclaration;
export interface Target {
  file: string;
  name: string;
  line: number;
  column: number;
  optOut: boolean;
}

function isFunction(node: ts.Node): node is Candidate {
  return (
    node &&
    (ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node) ||
      (ts.isMethodDeclaration(node) && ts.isObjectLiteralExpression(node.parent)))
  );
}

function nameOf(node: ts.Node) {
  if (ts.isComputedPropertyName(node) && ts.isStringLiteral(node.expression))
    return node.expression.text;
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isStringLiteral(node)) return node.text;
}

function isWrapper(node: ts.Node) {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isExpressionWithTypeArguments(node) ||
    ts.isNonNullExpression(node)
  );
}

function unwrap(node: ts.Node) {
  while (node && isWrapper(node)) node = node.expression;
  return node;
}

// Only value branches can supply the function. In a && b, a function in a
// would be truthy, so the expression could only return the function in b.
function branches(node: ts.Node): ts.Node[] | undefined {
  if (ts.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse];
  if (!ts.isBinaryExpression(node)) return;
  switch (node.operatorToken.kind) {
    case ts.SyntaxKind.QuestionQuestionToken:
    case ts.SyntaxKind.BarBarToken:
      return [node.left, node.right];
    case ts.SyntaxKind.AmpersandAmpersandToken:
      return [node.right];
  }
}

// Follow the binding outwards but match outcomes at the function itself.
function bindingExpression(node: ts.Node) {
  while (
    isWrapper(node.parent) ||
    branches(node.parent)?.includes(node) ||
    (ts.isCallExpression(node.parent) &&
      node.parent.arguments[0] === node &&
      ["memo", "forwardRef"].includes(nameOf(node.parent.expression) ?? ""))
  ) {
    node = node.parent;
  }
  return node;
}

function bindingName(expression: ts.Node) {
  const parent = expression.parent;
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent))
    return nameOf(parent.name);
}

function functionName(node: Candidate, expression = bindingExpression(node)) {
  const own = node.name && nameOf(node.name);
  const binding = bindingName(expression);
  // A hook binding can give a non-hook implementation its React role.
  if (hookName(binding)) return binding;
  if (hookName(own) || componentName(own)) return own;
  return binding ?? own;
}

function optsOut(statements: readonly ts.Statement[]) {
  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    if (["use no memo", "use no forget"].includes(statement.expression.text)) return true;
  }
  return false;
}

// The Compiler doesn't log functions it didn't select. Enumerate candidates
// independently from naming, JSX and hook usage, and references as JSX tags.
// TypeScript symbol resolution covers imported components, aliases and null-only renders.
export function targetsIn(program: ts.Program, filename: string) {
  const targets = new Map<string, Target>();
  const source = program.getSourceFile(filename);
  if (!source) throw new Error(`Compiler inventory could not read: ${filename}`);

  function add(fn: Candidate, name?: string) {
    if (!isFunction(fn) || !fn.body) return;
    const sf = fn.getSourceFile();
    // Compiler outcomes start at async/function, after export/default.
    const startPosition = ts.isFunctionDeclaration(fn)
      ? ((
          fn.modifiers?.find((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) ??
          fn.getChildren(sf).find((child) => child.kind === ts.SyntaxKind.FunctionKeyword)
        )?.getStart(sf) ?? fn.getStart(sf))
      : fn.getStart(sf);
    const start = sf.getLineAndCharacterOfPosition(startPosition);
    const key = `${resolve(sf.fileName)}:${start.line + 1}:${start.character}`;
    if (targets.has(key)) return;
    const own = functionName(fn);
    targets.set(key, {
      file: resolve(sf.fileName),
      name: hookName(own) || componentName(own) ? own! : (name ?? own ?? "(anonymous)"),
      line: start.line + 1,
      column: start.character,
      optOut: optsOut(sf.statements) || (ts.isBlock(fn.body) && optsOut(fn.body.statements)),
    });
  }

  const checker = program.getTypeChecker();
  function resolveSymbol(node: ts.Node) {
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol;
  }
  // A binding can resolve to several implementations. Visit every possible
  // value, including aliases across modules, but never revisit a symbol in a cycle.
  function addImplementations(
    expression: ts.Node,
    name?: string,
    seen = new Set<ts.Symbol>(),
  ): void {
    const node = unwrap(expression);
    if (isFunction(node)) return add(node, name);
    const choices = branches(node);
    if (choices) {
      for (const choice of choices) addImplementations(choice, name, seen);
      return;
    }
    if (
      ts.isCallExpression(node) &&
      ["memo", "forwardRef"].includes(nameOf(node.expression) ?? "") &&
      node.arguments[0]
    )
      return addImplementations(node.arguments[0], name, seen);
    if (!ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node)) return;
    const symbol = resolveSymbol(node);
    if (!symbol || seen.has(symbol)) return;
    seen.add(symbol);
    for (const declaration of symbol.declarations ?? []) {
      if (isFunction(declaration)) add(declaration, name);
      else if (
        (ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)) &&
        declaration.initializer
      )
        addImplementations(declaration.initializer, name, seen);
      else if (ts.isExportAssignment(declaration))
        addImplementations(declaration.expression, name, seen);
    }
  }
  function visit(node: ts.Node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      addImplementations(node.tagName, node.tagName.getText(source));
    }
    // Resolve aliases to their implementation. Matching the alias declaration
    // against the Compiler would always report it as unselected.
    if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && node.initializer) {
      const name = nameOf(node.name);
      if (hookName(name) || componentName(name)) addImplementations(node.initializer, name);
    }
    if (
      (ts.isExportSpecifier(node) || ts.isImportSpecifier(node)) &&
      !node.isTypeOnly &&
      !node.parent.parent.isTypeOnly
    ) {
      const name = nameOf(node.name);
      if (hookName(name) || (ts.isExportSpecifier(node) && componentName(name)))
        addImplementations(node.name, name);
    }
    if (isFunction(node) && node.body) {
      const expression = bindingExpression(node);
      const name = functionName(node, expression);
      const parent = expression.parent;
      const wrapped =
        ts.isCallExpression(parent) && parent.arguments[0] === expression
          ? bindingName(bindingExpression(parent))
          : undefined;
      const component =
        componentName(wrapped) ||
        ts.isExportAssignment(parent) ||
        (ts.isFunctionDeclaration(node) &&
          node.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
      let reactLike = false;
      function scan(child: ts.Node) {
        if (ts.isFunctionLike(child)) return;
        if (
          component &&
          (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child))
        )
          reactLike = true;
        if (ts.isCallExpression(child)) {
          const called = nameOf(child.expression);
          const symbol = resolveSymbol(child.expression);
          const resolved = symbol?.name;
          // Connect's server.middlewares.use registers a Vite middleware, not a React hook.
          const middleware =
            resolved === "use" &&
            ts.isPropertyAccessExpression(child.expression) &&
            symbol?.declarations?.some((d) =>
              /[/\\]node_modules[/\\]vite[/\\]/.test(d.getSourceFile().fileName),
            );
          const testAPI = symbol?.declarations?.some((declaration) =>
            /[/\\]node_modules[/\\](?:vitest|@vitest|playwright|@playwright)[/\\]/.test(
              declaration.getSourceFile().fileName,
            ),
          );
          if (
            (!middleware && !testAPI && (hookName(called) || hookName(resolved))) ||
            (component && (called === "createElement" || resolved === "createElement"))
          )
            reactLike = true;
        }
        if (!reactLike) ts.forEachChild(child, scan);
      }
      if (hookName(name) || componentName(name)) add(node, name);
      else {
        scan(node.body);
        if (reactLike) add(node, wrapped ?? name);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...targets.values()];
}

export type Config = Pick<ts.ParsedCommandLine, "fileNames" | "options" | "projectReferences"> & {
  path: string;
};
const configs = new Map<string, Config>();
function readConfig(path: string): Config {
  if (configs.has(path)) return configs.get(path)!;
  const fail = (errors: ts.Diagnostic[]) => {
    throw new Error(
      errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, "\n")).join("\n"),
    );
  };
  const { config, error } = ts.readConfigFile(path, (file) => ts.sys.readFile(file));
  if (error) fail([error]);
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dirname(path));
  if (parsed.errors.length) fail(parsed.errors);
  const { fileNames, options, projectReferences } = parsed;
  const result = { path, fileNames, options, projectReferences };
  configs.set(path, result);
  return result;
}

/** The tsconfig that lists the file, or else the closest one above it. */
export function configFor(project: Project, file: string): Config | undefined {
  const candidates = project.tsconfig.map(readConfig);
  return (
    candidates.find(({ fileNames }) => fileNames.includes(file)) ??
    candidates
      .filter(({ path }) => file.startsWith(dirname(path) + "/"))
      .sort((a, b) => b.path.length - a.path.length)[0]
  );
}
