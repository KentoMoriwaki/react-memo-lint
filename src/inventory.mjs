import ts from "typescript";
import { componentName, hookName } from "./ast.mjs";
import { dirname, resolve } from "node:path";

function isFunction(node) {
  return (
    node &&
    (ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node) ||
      (ts.isMethodDeclaration(node) && ts.isObjectLiteralExpression(node.parent)))
  );
}

function nameOf(node) {
  if (ts.isComputedPropertyName(node) && ts.isStringLiteral(node.expression))
    return node.expression.text;
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isStringLiteral(node)) return node.text;
}

function isWrapper(node) {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isExpressionWithTypeArguments(node) ||
    ts.isNonNullExpression(node)
  );
}

function unwrap(node) {
  while (node && isWrapper(node)) node = node.expression;
  return node;
}

// Resolve the binding outside type annotations, but match outcomes at the function itself.
function bindingExpression(node) {
  while (
    isWrapper(node.parent) ||
    (ts.isCallExpression(node.parent) &&
      node.parent.arguments[0] === node &&
      ["memo", "forwardRef"].includes(nameOf(node.parent.expression)))
  ) {
    node = node.parent;
  }
  return node;
}

function bindingName(expression) {
  const parent = expression.parent;
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent))
    return nameOf(parent.name);
}

function functionName(node, expression = bindingExpression(node)) {
  const own = node.name && nameOf(node.name);
  const binding = bindingName(expression);
  // A hook binding can give a non-hook implementation its React role.
  if (hookName(binding)) return binding;
  if (hookName(own) || componentName(own)) return own;
  return binding ?? own;
}

function optsOut(statements) {
  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break;
    if (["use no memo", "use no forget"].includes(statement.expression.text)) return true;
  }
  return false;
}

// The Compiler doesn't log functions it didn't select. Enumerate candidates
// independently from naming, JSX and hook usage, and references as JSX tags.
// TypeScript symbol resolution covers imported components, aliases and null-only renders.
export function targetsIn(program, filename) {
  const targets = new Map();
  const source = program.getSourceFile(filename);
  if (!source) throw new Error(`Compiler inventory could not read: ${filename}`);

  function add(fn, name) {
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
      name: hookName(own) || componentName(own) ? own : (name ?? own ?? "(anonymous)"),
      line: start.line + 1,
      column: start.character,
      optOut: optsOut(sf.statements) || (ts.isBlock(fn.body) && optsOut(fn.body.statements)),
    });
  }

  const checker = program.getTypeChecker();
  function resolveSymbol(node) {
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol;
  }
  function functionForSymbol(symbol, seen = new Set()) {
    if (!symbol || seen.has(symbol)) return;
    seen.add(symbol);
    for (const declaration of symbol.declarations ?? []) {
      if (isFunction(declaration) && declaration.body) return declaration;
      if (
        ((ts.isVariableDeclaration(declaration) || ts.isPropertyAssignment(declaration)) &&
          declaration.initializer) ||
        ts.isExportAssignment(declaration)
      ) {
        const init = unwrap(declaration.initializer ?? declaration.expression);
        if (isFunction(init)) return init;
        if (ts.isIdentifier(init) || ts.isPropertyAccessExpression(init)) {
          const resolved = functionForSymbol(resolveSymbol(init), seen);
          if (resolved) return resolved;
        }
        if (
          ts.isCallExpression(init) &&
          ["memo", "forwardRef"].includes(nameOf(init.expression)) &&
          init.arguments[0]
        ) {
          const inner = unwrap(init.arguments[0]);
          if (isFunction(inner)) return inner;
          const resolved = functionForSymbol(resolveSymbol(inner), seen);
          if (resolved) return resolved;
        }
      }
    }
  }
  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const fn = functionForSymbol(resolveSymbol(node.tagName));
      if (fn) add(fn, node.tagName.getText(source));
    }
    // Resolve aliases to their implementation. Matching the alias declaration
    // against the Compiler would always report it as unselected.
    if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && node.initializer) {
      const name = nameOf(node.name);
      if (hookName(name) || componentName(name)) {
        const init = unwrap(node.initializer);
        if (ts.isIdentifier(init) || ts.isPropertyAccessExpression(init)) {
          add(functionForSymbol(resolveSymbol(init)), name);
        }
      }
    }
    if (
      (ts.isExportSpecifier(node) || ts.isImportSpecifier(node)) &&
      !node.isTypeOnly &&
      !node.parent.parent.isTypeOnly
    ) {
      const name = nameOf(node.name);
      if (hookName(name) || (ts.isExportSpecifier(node) && componentName(name)))
        add(functionForSymbol(resolveSymbol(node.name)), name);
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
      function scan(child) {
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
            symbol.declarations?.some((d) =>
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

const configs = new Map();
function readConfig(path) {
  if (configs.has(path)) return configs.get(path);
  const fail = (errors) => {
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
export function configFor(project, file) {
  const candidates = project.tsconfig.map(readConfig);
  return (
    candidates.find(({ fileNames }) => fileNames.includes(file)) ??
    candidates
      .filter(({ path }) => file.startsWith(dirname(path) + "/"))
      .sort((a, b) => b.path.length - a.path.length)[0]
  );
}
