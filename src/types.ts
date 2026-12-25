import type { Context, Node } from "@oxlint/plugins";
import type { Config } from "./inventory.js";
import { dirname } from "node:path";
import ts from "typescript";
import { configFor } from "./inventory.js";
import { findProject } from "./project.js";

// Oxlint's JS rules have no type information. Resolve only the expressions that
// need it, with the same TypeScript projects as the Vite plugin.
const programs = new Map<string, ts.Program>();
export function programFor(filename: string, text: string) {
  const project = findProject(dirname(filename));
  const config = project && configFor(project, filename);
  const key = config?.path ?? "";
  const loaded = programs.get(key);
  if (loaded?.getSourceFile(filename)?.text === text) return loaded;
  const program = loadProgram(config, [filename], loaded, (path) =>
    path === filename ? text : undefined,
  );
  programs.set(key, program);
  return program;
}

export function loadProgram(
  config: Config | undefined,
  files: string[],
  previous: ts.Program | undefined,
  sourceFor: (path: string) => string | undefined,
) {
  const options = config?.options ?? {
    jsx: ts.JsxEmit.Preserve,
    strict: true,
    target: ts.ScriptTarget.ESNext,
    types: [],
  };
  const host = ts.createCompilerHost(options, true);
  const read = host.readFile.bind(host);
  host.readFile = (path) => sourceFor(path) ?? read(path);
  const roots = new Set(config?.fileNames);
  for (const file of files) roots.add(file);
  return ts.createProgram({
    options,
    rootNames: [...roots],
    projectReferences: config?.projectReferences,
    host,
    oldProgram: previous,
  });
}

export function expressionType(context: Context, expression: Node) {
  const program = programFor(context.filename, context.sourceCode.text);
  const file = program.getSourceFile(context.filename);
  if (!file) return undefined;
  const [start, end] = expression.range;
  // This helper is available at runtime but omitted from the public declarations.
  const { getTokenAtPosition } = ts as typeof ts & {
    getTokenAtPosition(file: ts.SourceFile, offset: number): ts.Node;
  };
  let node = getTokenAtPosition(file, start);
  while (node && node.end <= end) {
    if (node.end === end && node.getStart(file) === start)
      return program.getTypeChecker().getTypeAtLocation(node);
    node = node.parent;
  }
  return undefined;
}
