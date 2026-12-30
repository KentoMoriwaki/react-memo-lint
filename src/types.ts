import type { Context } from "@oxlint/plugins";
import { unwrap, type Node } from "./ast.js";
import type { Project } from "./project.js";
import { setTimeout } from "node:timers";
import { dirname, resolve } from "node:path";
import { getTokenAtPosition, type SourceFile } from "typescript/ast";
import { createFileSystemLayer } from "typescript/fs";
import {
  API,
  formatDiagnostics,
  JsxEmit,
  ScriptTarget,
  TypeFlags,
  type Program,
  type SyntheticProjectId,
  type Snapshot,
  type Type,
} from "typescript/sync";
import { findProject } from "./project.js";

export function readConfigs(api: API, project: Project) {
  return project.tsconfig.map((path) => {
    const parsed = api.parseConfigFile(path);
    if (parsed.errors.length) throw new Error(formatDiagnostics(parsed.errors, api));
    return { path, parsed, files: new Set<string>(parsed.fileNames) };
  });
}

export type Config = ReturnType<typeof readConfigs>[number];

/** The tsconfig that lists the file, or else the closest one above it. */
export function configFor(configs: Config[], file: string) {
  return (
    configs.find(({ files }) => files.has(file)) ??
    configs
      .filter(({ path }) => file.startsWith(dirname(path) + "/"))
      .sort((a, b) => b.path.length - a.path.length)[0]
  );
}

export function programOptions(config: Config | undefined, files: string[]) {
  const roots = new Set(config?.files);
  for (const file of files) roots.add(file);
  return {
    rootFiles: [...roots],
    compilerOptions: config?.parsed.options ?? {
      jsx: JsxEmit.Preserve,
      strict: true,
      target: ScriptTarget.ESNext,
      types: [],
    },
    options: { projectReferences: config?.parsed.projectReferences },
  };
}

// Oxlint shares one native client across its synchronous rules. Keep the latest
// snapshot for each tsconfig so an editor change only replaces the edited text.
class LintSession {
  private readonly api = new API();
  private readonly configs = new Map<Project, Config[]>();
  private readonly programs = new Map<
    Config | undefined,
    {
      snapshot: Snapshot;
      program: Program<SyntheticProjectId>;
    }
  >();

  // The sync API closes its child on process exit. Release an idle editor's
  // snapshots earlier, while the client is still able to receive requests.
  private idle = setTimeout(() => {
    for (const { snapshot } of this.programs.values()) snapshot.dispose();
    this.api.close();
    session = undefined;
  }, 30_000).unref();

  entry(file: string, text: string, trial = false) {
    this.idle.refresh();
    const project = findProject(dirname(file));
    if (project && !this.configs.has(project))
      this.configs.set(project, readConfigs(this.api, project));
    const config = project && configFor(this.configs.get(project)!, file);
    const previous = this.programs.get(config);
    const source = previous?.program.getSourceFile(file);
    if (previous && source?.text === text) return { ...previous, temporary: false };

    const fileSystem = createFileSystemLayer([[file, text]]);
    if (!previous) {
      const snapshot = this.api.createSnapshot({
        fileSystem,
        createPrograms: [programOptions(config, [file])],
      });
      const program = snapshot.operation.createdPrograms[0];
      if (!trial) this.programs.set(config, { snapshot, program });
      return { snapshot, program, temporary: trial };
    }

    // A new file may not have been in the original tsconfig. Keep the other
    // editor buffers when adding it to the roots of this program.
    const id = previous.program.id;
    const snapshot = previous.snapshot.update({
      fileSystem,
      ensurePrograms: [id],
      reconfigurePrograms: source
        ? undefined
        : [{ id, ...programOptions(config, [...previous.program.getRootFileNames(), file]) }],
    });
    const program = snapshot.getProgram(id)!;
    if (!trial) {
      this.programs.set(config, { snapshot, program });
      previous.snapshot.dispose();
    }
    return { snapshot, program, temporary: trial };
  }
}

let session: LintSession | undefined;
export function programFor(filename: string, text: string) {
  session ??= new LintSession();
  return session.entry(resolve(filename), text).program;
}

// Trial edits must never replace other rules' view of an unsaved file.
export function withTrialProgram<T>(filename: string, text: string, read: (program: Program) => T) {
  session ??= new LintSession();
  const entry = session.entry(resolve(filename), text, true);
  try {
    return read(entry.program);
  } finally {
    if (entry.temporary) entry.snapshot.dispose();
  }
}

function nodeAt(file: SourceFile, expression: Node) {
  const [start, end] = expression.range;
  let node = getTokenAtPosition(file, start);
  while (node && node.end <= end) {
    if (node.end === end && node.getStart(file) === start) return node;
    node = node.parent;
  }
}

// Resolve the known expressions in one request. Follow local bindings on
// demand and retain their types only until the current rule finishes.
export function expressionTypes(context: Context, expressions: Node[]) {
  const filename = resolve(context.filename);
  const program = programFor(filename, context.sourceCode.text);
  const file = program.getSourceFile(filename);
  const checker = program.getProject().checker;
  const types = new Map<Node, Type | undefined>();
  function load(nodes: Node[]) {
    if (!file) return;
    const matches = nodes.flatMap((expression) => {
      const node = nodeAt(file, expression);
      return node ? [{ expression, node }] : [];
    });
    if (!matches.length) return;
    const results = checker.getTypeAtLocation(matches.map((match) => match.node));
    for (const [i, match] of matches.entries()) types.set(match.expression, results[i]);
  }
  load(expressions);
  function typeOf(expression: Node) {
    if (!types.has(expression)) load([expression]);
    return types.get(expression);
  }
  // A method called "find" or "get" can also be a user-defined factory.
  // Require a known collection and the original standard library method.
  typeOf.isCollectionRead = (receiver: Node, method: string | undefined) => {
    if (!method || !["at", "find", "findLast", "get"].includes(method)) return false;
    const type = typeOf(receiver)?.getNonNullableType();
    if (!type) return false;
    return (type.isUnionType() ? type.getTypes() : [type]).every((part) => {
      const collection =
        method === "get"
          ? ["Map", "ReadonlyMap", "WeakMap"].includes(part.getSymbol()?.name ?? "")
          : checker.isArrayType(part) || part.isTupleType();
      if (!collection) return false;
      const declarations = part.getProperty(method)?.declarations;
      return (
        !!declarations?.length &&
        declarations.every((decl) => {
          const file = decl.resolve()?.getSourceFile();
          return !!file && program.isSourceFileDefaultLibrary(file);
        })
      );
    });
  };
  return typeOf;
}

export function isPrimitive(typeOf: ReturnType<typeof expressionTypes>, expression: Node) {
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
