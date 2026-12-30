import { compileSource, lintSource, type Compilation, type Position } from "../compile.js";
import { parse, InspectionError } from "../inspect.js";
import { analyze } from "../memo-lint/analyze.js";
import type { Finding } from "../memo-lint/memo-lint.js";
import type { Project } from "../project.js";
import { apply, type Edit } from "./edits.js";
import { removals } from "./remove.js";
import { typeChecks } from "./extract.js";
import { withHookResult, guards, noWider, observe, preserves, proposals } from "./restore.js";

// Extraction moves comments inside the initializer with it. All other
// comments, including those on the declaration, must stay in order.
function commentsOf(ast: ReturnType<typeof parse>, moved?: Edit) {
  const comments = ast.comments ?? [];
  const inside = (c: (typeof comments)[number]) =>
    !!moved && c.start! >= moved.start && c.end! <= moved.end;
  const ordered = moved
    ? [...comments.filter((c) => !inside(c)), ...comments.filter(inside)]
    : comments;
  return JSON.stringify(ordered.map((c) => [c.type, c.value]));
}

function state(
  file: string,
  source: string,
  project: Project,
  result?: Compilation,
  initial?: Finding[],
) {
  const compilation = result ?? compileSource(file, source, { memoIr: true, sourcemap: true });
  const ast = parse(file, source);
  const findings = initial ?? analyze(file, source, compilation, project, { trial: ast });
  const drops = findings.filter((f) => f.rule === "no-dropped-memoization");
  const comments = commentsOf(ast);
  const diagnostics = lintSource(file, source);
  const issues = [
    ...findings.map((f) => [f.rule, f.function, f.kind, f.facts?.value?.name].join("/")),
    ...diagnostics.map((d) => d.category + "/" + d.message),
  ];
  return { file, source, project, compilation, drops, ast, comments, issues, diagnostics };
}
type State = ReturnType<typeof state>;

function trial(current: State, edits: Edit[], removing: boolean, hook?: string) {
  const { file, source, compilation, project } = current;
  const text = apply(source, edits);
  // Most rejected removals already differ in JS. Avoid materializing
  // the module's full IR and source map until the cheap comparison passes.
  if (removing && compileSource(file, text).code !== compilation.code) return;
  const result = compileSource(file, text, { memoIr: true, sourcemap: true });
  if (
    !result.code ||
    (result.code === compilation.code) !== removing ||
    result.events.length !== compilation.events.length + (hook ? 1 : 0)
  )
    return;
  // Extraction appends exactly one new top-level hook after all existing
  // functions. All original outcomes still have to match individually.
  if (hook) {
    const extra = result.events.at(-1);
    if (
      extra?.kind !== "CompileSuccess" ||
      extra.fnName !== hook ||
      !text.startsWith("function " + hook, extra.fnLoc.start.index)
    )
      return;
  }
  // An import edit shifts all functions. Compare outcomes at the translated
  // starts, not just the number of functions which still compile.
  const ordered = edits.toSorted((a, b) => b.start - a.start);
  for (const [i, event] of compilation.events.entries()) {
    let start = event.fnLoc?.start.index;
    if (start == null) return;
    for (const edit of ordered) {
      if (edit.end <= start) start += edit.text.length - (edit.end - edit.start);
      else if (edit.start <= start) return;
    }
    const after = result.events[i];
    if (event.kind !== after.kind || after.fnLoc?.start.index !== start) return;
  }
  const next = state(file, text, project, result);
  if (
    (hook ? commentsOf(current.ast, edits[0]) : current.comments) !== next.comments ||
    (!removing && next.drops.length >= current.drops.length)
  )
    return;
  const issues = current.issues.slice();
  for (const issue of next.issues) {
    const i = issues.indexOf(issue);
    if (i < 0) return;
    issues.splice(i, 1);
  }
  return next;
}

type Guidance = Map<Finding, string>;

function restore(current: State, tips?: Guidance) {
  const { file, source, compilation } = current;
  const observations = new Map<number, ReturnType<typeof observe>>();
  for (const finding of current.drops) {
    const loc = finding.functionLoc;
    if (
      !loc ||
      !finding.loc ||
      !finding.kind ||
      !(
        finding.kind.startsWith("unfrozen-") ||
        finding.kind === "unexplained" ||
        finding.kind === "hoisted-hook-value"
      )
    )
      continue;
    const index = compilation.events.findIndex(
      (e) => e.fnLoc?.start.line === loc.line && e.fnLoc.start.column === loc.column,
    );
    const event = compilation.events[index];
    if (event?.kind !== "CompileSuccess") continue;
    if (!observations.has(index))
      observations.set(
        index,
        observe(file, source, compilation, event.fnLoc.start.index, current.ast),
      );
    const before = observations.get(index);
    if (!before) continue;
    // Do not freeze an impure input such as Date.now() even if the
    // original and changed programs both have the same purity warning.
    const purity = current.diagnostics.find(
      (d) =>
        d.category === "Purity" &&
        (!d.loc ||
          (d.loc.start.index >= event.fnLoc.start.index &&
            d.loc.start.index < before.fn.node.end!)),
    );
    if (purity) {
      const line = purity.loc ? "L" + purity.loc.start.line + " の " : "";
      tips?.set(
        finding,
        "先に " +
          line +
          "purity を直してください。時刻などはイベント時に取得して state や props で渡し、再検査してください。空の依存配列で固定しないでください。",
      );
      continue;
    }
    const choices = proposals(file, source, before, finding, current.project.manualMemoization);
    if (!choices?.options.length) continue;
    const { name, options } = choices;
    const old = guards(before);
    const verified: { next: State; rows: typeof old; option: (typeof options)[number] }[] = [];
    for (const option of options) {
      const next = trial(current, option.edits, false, option.hook);
      if (!next) continue;
      let after = observe(
        file,
        next.source,
        next.compilation,
        next.compilation.events[index].fnLoc!.start.index,
        next.ast,
      );
      if (!after) continue;
      if (option.hook) {
        const hook = observe(
          file,
          next.source,
          next.compilation,
          next.compilation.events.at(-1)!.fnLoc!.start.index,
          next.ast,
        );
        if (!hook) continue;
        after = withHookResult(after, name, hook, option.fields);
        if (!after) continue;
      }
      const rows = guards(after, name === "return");
      if (!rows.has(name) || !preserves(old, rows)) continue;
      if (next.drops.some((d) => d.function === finding.function && d.facts?.value?.name === name))
        continue;
      verified.push({ next, rows, option });
    }
    // Moves precede wrappers on a tie. Leave incomparable alternatives to
    // the author rather than turning a count of inputs into a cost model.
    const best = verified.find((a) =>
      verified.every((b) => a === b || noWider(a.rows, b.rows, name)),
    );
    if (!best) {
      // The shared diagnostic already points to the reference to fix first.
      if (finding.facts?.unit?.referencesBeforeDeclaration) continue;
      tips?.set(
        finding,
        verified.length
          ? "候補の再計算条件に包含関係がありません。独立に変わる入力ごとに計算を分けてください。"
          : "消失の減少と既存のキャッシュを保つ修正を確認できません。hook の呼び出しと、戻り値からの計算を別の文に分けて再検査してください。",
      );
      continue;
    }
    // A wider move would hide this drop permanently. If the narrow hook
    // cannot be typed safely, leave the choice to the author.
    if (best.option.hook && !typeChecks(file, source, best.next.source)) {
      tips?.set(
        finding,
        '計算を "use memo" 付きの ' +
          best.option.hook +
          " に分けると型エラーが増えます。引数と戻り値の型や、関数内だけで使える型を確認してください。",
      );
      continue;
    }
    const deps = best.rows.get(name)!.deps.join(", ");
    return {
      next: best.next,
      loc: finding.loc,
      message: name + best.option.label + "生成コードの比較条件は [" + deps + "] です。",
    };
  }
}

function remove(current: State) {
  const compiled = new Set(
    current.compilation.events.flatMap((e) =>
      e.kind === "CompileSuccess" ? [e.fnLoc.start.index] : [],
    ),
  );
  for (const { edits, label, loc, typed } of removals(current.ast, current.source, compiled)) {
    const next = trial(current, edits, true);
    // Moving a type argument onto the declaration can trigger excess
    // property checks which did not apply to the factory return value.
    if (next && (!typed || typeChecks(current.file, current.source, next.source)))
      return { next, loc, label };
  }
}

export interface Plan {
  source: string;
  kind: "restore" | "remove";
  loc: Position;
  message: string;
}

// Every restoration strictly reduces the number of drops. Every deletion
// preserves or reduces it and removes a manual hook. Reparse after each
// step and publish one fix so Oxlint never combines stale proposals.
export function plan(
  file: string,
  source: string,
  project: Project,
  compilation?: Compilation,
  findings?: Finding[],
  tips?: Guidance,
): Plan | undefined {
  try {
    let current = state(file, source, project, compilation, findings);
    const repairs: string[] = [];
    const removed = new Map<string, number>();
    let first: Pick<Plan, "kind" | "loc"> | undefined;
    for (;;) {
      const addition = current.drops.length
        ? restore(current, first ? undefined : tips)
        : undefined;
      if (addition) {
        first ??= { kind: "restore", loc: addition.loc };
        repairs.push(addition.message);
        current = addition.next;
        continue;
      }
      const deletion = remove(current);
      if (!deletion) break;
      first ??= { kind: "remove", loc: deletion.loc };
      removed.set(deletion.label, (removed.get(deletion.label) ?? 0) + 1);
      current = deletion.next;
    }
    if (!first) return;
    if (removed.size) {
      const labels = Array.from(removed, ([name, count]) => name + " " + count + " 件").join("、");
      repairs.push(
        "Compiler の生成 JS が変わらない手動メモを外します（" +
          labels +
          "）。型の推論が変わる場合は変数に型を指定してください。",
      );
    }
    return {
      ...first,
      source: current.source,
      message: "このファイルの自動修正内容\n" + repairs.join("\n"),
    };
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof InspectionError)) throw error;
  }
}
