// Developer helpers for examining generated code and comparing two revisions.
import { traverse } from "@babel/core";
import { compileSource, eventDiagnostic } from "../src/compile.mjs";
import { nameOf, parse, parseCompiled } from "../src/inspect.mjs";

export function functionsIn(filename, source, name) {
  const ast = parse(filename, source);
  const matches = [];
  traverse(ast, {
    Function(path) {
      if (nameOf(path)?.name === name) matches.push(path);
    },
  });
  return matches;
}

function at(loc, fn) {
  return loc?.start.index === fn.node.start || loc?.start.index === fn.node.body.start;
}

export function compileTarget(filename, source, fn, printIR = false) {
  const result = compileSource(filename, source, {
    sourcemap: true,
    memoIr: printIR,
  });
  const matching = result.events.filter((e) => at(e.fnLoc, fn));
  const success = matching.find((e) => e.kind === "CompileSuccess");
  if (!success) {
    const failure = result.events.find((e) => e.kind === "TransformError") ?? matching[0];
    const reason = failure ? eventDiagnostic(filename, failure) : null;
    throw new Error(
      filename +
        ":" +
        fn.node.loc.start.line +
        " " +
        (reason ? reason.kind + " " + (reason.reason ?? "") : "Compiler 未選択"),
    );
  }
  const name = nameOf(fn);
  let compiled;
  traverse(parseCompiled(filename, source, result), {
    Function(path) {
      const candidate = nameOf(path);
      if (candidate?.name === name.name && candidate.loc?.start.index === name.start)
        compiled = path;
      path.skip();
    },
  });
  if (!compiled) throw new Error("生成された関数を元の位置に対応付けられませんでした");
  return {
    compiled,
    success,
    ir: printIR ? JSON.stringify(success.memoIr, null, 2) : undefined,
  };
}

export function differences(before, after) {
  const names = new Set([...before, ...after].map((r) => r.name));
  const changes = [];
  for (const name of names) {
    const state = (rows) =>
      rows.filter((row) => row.name === name).map(({ kind, deps }) => ({ kind, deps }));
    const a = state(before),
      b = state(after);
    if (JSON.stringify(a) !== JSON.stringify(b)) changes.push({ name, before: a, after: b });
  }
  return changes;
}
