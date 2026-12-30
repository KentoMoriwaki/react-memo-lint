/**
 * memo-lint: React Compiler がきれいにメモ化できる、厳密な書き方に矯正する linter。
 *
 * 方針
 * - ここでは判定根拠を返す。依存関係と修正のヒントは analyze.ts で補い、詳しい直し方は docs/memo-lint.md にまとめる。
 * - 直し方が文書で決まらないルール・種類は作らない。書き直しで解決し、その直し方が明確なら、実際には問題のないコードでも報告する。
 * - 判定は関数ごとに閉じる。関数ごとに「入力が安定なら返り値も安定」を徹底すれば、全体も安定する。
 *
 * ルール（rule / kind）
 *   require-compilation   Compiler の対象に選ばれていない（rules.ts で検査）
 *     hook-not-compiled     hook が対象になっていない
 *     not-selected          Compiler が対象に選ばない位置の component / hook
 *   no-bailout            Compiler が関数のコンパイルを断念した
 *     incompatible-library  中で値を書き換える作りのライブラリ
 *     ref-passed-to-function, ref-in-render, unrecognized-ref, frozen-value-mutated,
 *     unsupported-syntax, used-before-declaration, memo-extra-dependency, memo-missing-dependency,
 *     memo-not-preserved, compiler-error
 *   no-dropped-memoization          hook のせいで捨てられたメモ化の単位（Compiler の IR から）
 *     unfrozen-across-hooks, unfrozen-hook-input, ref-across-hooks, rest-param-across-hooks,
 *     hoisted-hook-value, hoisted-declaration, use-in-expression, use-in-loop, unexplained
 *   require-hook-destructuring  不安定な戻り値から要素を宣言時に取り出す
 *   no-unstable-hook-input      同じコンポーネント内で不安定な参照を hook に渡している
 *   require-hook-contract           戻り値を使っているライブラリの hook に、契約がない
 *     library-hook
 *
 * 報告 1 件の形
 *   {rule, kind, file, loc: {line, column}, function, message, facts}
 *   - rule / kind: 公開ルール名と内部の分類。
 *   - loc: 直す所の位置（値の宣言、関数の先頭、Compiler のエラーの位置など）。
 *   - message: 何が見つかったか。どの値が、どの行で、何をして、その結果どうなったか（メモ化されていない値など）。
 *     直すのに要る事実（間にある hook、渡している呼び出し、使っている所など）は含めるが、「〜してください」は書かない。
 *   - facts: message に書いた事実を、機械でも読める形で持つ（ルールごとに中身が違う）。
 *
 * 使い方
 *   const lint = createMemoLint({babel, contracts, aliases});
 *   // transform の結果を replay.ts で lint.logger に渡す
 *   const {findings} = lint.result({files, astFor});
 */

import type Babel from "@babel/core";
import type { NodePath, Scope } from "@babel/traverse";
import type * as t from "@babel/types";
import type { Position } from "../compile.js";
import type { Contract, Project } from "../project.js";
import type { Dropped } from "./detector.js";
import type { Logger } from "./ir.js";
import path from "node:path";
import { createDetector } from "./detector.js";

type Fn = NodePath<t.Function>;
interface Failure {
  kind: "error";
  start: Position;
  loc: Position | null;
  fnName: string | null;
  fromDiagnostic: boolean;
  category: string | null;
  reason: string;
  message: string | null;
  hint: string | null;
}
type Outcomes = Map<string, Failure | { kind: "success" | "skip" }>;
interface Callee {
  kind: string;
  module?: string;
  name: string;
  imported?: string;
  member?: string;
}
interface DroppedUnit {
  start: number | null;
  end: number | null;
  values: string[];
  hooks: ReturnType<typeof at>[];
  referencesBeforeDeclaration?: ReturnType<typeof at>[];
}

export interface Finding {
  rule: keyof typeof RULES | "no-lint-suppression";
  kind?: string;
  file?: string | null;
  function?: string | null;
  functionLoc?: Position | null;
  loc?: Position | null;
  message: string;
  facts?: Record<string, unknown> & {
    value?: { name: string | null };
    unit?: DroppedUnit;
    usedBy?: { name: string | null; usedBeforeDeclaration: boolean } | null;
  };
}

const HOOK_RE = /^use[A-Z0-9]/;
const isHookName = (n?: string | null) => typeof n === "string" && (n === "use" || HOOK_RE.test(n));
const isComponentName = (n?: string | null) => typeof n === "string" && /^[A-Z]/.test(n);
const REACT_MODULES = new Set(["react", "react-dom"]);
const WRAPPERS = new Set(["memo", "forwardRef"]);

/** React の組み込み hook で、毎回新しい配列を返すもの（要素は安定） */
const REACT_CONTRACTS: Record<string, Contract> = {
  useState: {
    returns: "unstable",
    reason: "毎回新しい配列を返す",
    props: { 0: { returns: "stable" }, 1: { returns: "stable" } },
  },
  useReducer: {
    returns: "unstable",
    reason: "毎回新しい配列を返す",
    props: { 0: { returns: "stable" }, 1: { returns: "stable" } },
  },
  useTransition: {
    returns: "unstable",
    reason: "毎回新しい配列を返す",
    props: { 0: { returns: "stable" }, 1: { returns: "stable" } },
  },
  useActionState: {
    returns: "unstable",
    reason: "毎回新しい配列を返す",
    props: { 0: { returns: "stable" }, 1: { returns: "stable" }, 2: { returns: "stable" } },
  },
  useOptimistic: {
    returns: "unstable",
    reason: "毎回新しい配列を返す",
    props: { 0: { returns: "stable" }, 1: { returns: "stable" } },
  },
};

/** Oxlint のルール名と、原因の判定に使う内部の種類。 */
const RULES = {
  "require-compilation": ["hook-not-compiled", "not-selected"],
  "no-bailout": [
    "incompatible-library",
    "ref-passed-to-function",
    "ref-in-render",
    "unrecognized-ref",
    "frozen-value-mutated",
    "unsupported-syntax",
    "used-before-declaration",
    "memo-extra-dependency",
    "memo-missing-dependency",
    "memo-not-preserved",
    "compiler-error",
  ],
  "no-dropped-memoization": [
    "unfrozen-across-hooks",
    "unfrozen-hook-input",
    "ref-across-hooks",
    "rest-param-across-hooks",
    "hoisted-hook-value",
    "hoisted-declaration",
    "use-in-expression",
    "use-in-loop",
    "unexplained",
  ],
  "require-hook-destructuring": ["destructure-result", "rest-result"],
  "no-unstable-hook-input": ["used-as-input", "forwarded-by-hook"],
  "require-hook-contract": ["library-hook"],
};

const locKey = (loc?: Position | null) => (loc ? `${loc.line}:${loc.column}` : "?");
const lineOf = (loc?: Position | null) => (loc ? `L${loc.line}` : "?");

/* ------------------------------------------------------------------ no-dropped-memoization: hook のせいで捨てられたメモ化 */

const listUpTo = (items: string[], n: number) =>
  items.length > n
    ? `${items.slice(0, n).join("、")} ほか ${items.length - n} 個`
    : items.join("、");
const at = (name: string | null, loc: Position | null) => ({ name, line: loc?.line ?? null });

/**
 * 捨てられた単位 1 つ → 報告の配列。
 * 単位を伸ばした値（hook より前に作られ、hook より後ろで書き換えられうるとされた値）ごとに 1 件。
 * その値が見つからない単位（巻き上げ、条件の中の use、ループの中の use）は、単位ごとに 1 件。
 */
function droppedMemoFindings(
  f: Dropped,
  { inLoop }: { inLoop: (loc: Position | null) => boolean },
): Finding[] {
  const hooks = f.hooks.map((h) => `\`${h.name}\`（${lineOf(h.loc)}）`);
  const valueNames = [
    ...f.values.map((v) => `\`${v}\``),
    ...[...new Set(f.unnamed)].map((u) => `\`${u}\``),
  ];
  const start = lineOf(f.loc);
  const end = lineOf(f.extendedBy?.loc);
  const unitText = `${start}〜${end} のメモ化の単位に hook があるため、Compiler は単位ごとキャッシュをやめました（メモ化されていない値: ${listUpTo(valueNames, 6) || "値"}）。`;
  const unit: DroppedUnit = {
    start: f.loc?.line ?? null,
    end: f.extendedBy?.loc?.line ?? null,
    values: [...f.values],
    hooks: f.hooks.map((h) => at(h.name, h.loc)),
  };
  const base = {
    rule: "no-dropped-memoization" as const,
    file: f.file,
    function: f.function,
    functionLoc: f.functionLoc,
  };

  // 値ではなく、書き方の形で決まるもの
  const loopUse = f.hooks.find((h) => h.name === "use" && inLoop(h.loc));
  if (loopUse) {
    return [
      {
        ...base,
        kind: "use-in-loop",
        loc: f.loc,
        message: `\`use\`（${lineOf(loopUse.loc)}）がループの中にあり、そのループで作る値と同じ単位に入っています。${unitText}`,
        facts: { use: at("use", loopUse.loc), unit },
      },
    ];
  }
  if (f.extendedBy?.reason === "branch" && f.hooks.some((h) => h.name === "use")) {
    return [
      {
        ...base,
        kind: "use-in-expression",
        loc: f.loc,
        message: `条件の中の \`use(…)\` と、値を作る計算が同じ式（${start}）にあります。${unitText}`,
        facts: { unit },
      },
    ];
  }
  // 宣言より前に使われた変数（巻き上げ）: 単位の中のものを全部
  const hoisted = (f.hoisted ?? []).map((h) => {
    const name = `\`${h.name}\``;
    const use = h.user
      ? `${h.user.name ? `\`${h.user.name}\`` : "クロージャ"}（${lineOf(h.user.loc)}）`
      : `${start} のクロージャ`;
    const facts = {
      variable: at(h.name, h.declLoc),
      usedBy: h.user
        ? {
            name: h.user.name,
            line: h.user.loc?.line ?? null,
            usedBeforeDeclaration: !h.user.movable,
          }
        : null,
      unit,
    };
    if (h.fromHook) {
      return {
        ...base,
        kind: "hoisted-hook-value",
        loc: h.user?.loc ?? f.loc,
        facts,
        message: `hook の戻り値 ${name}（${lineOf(h.declLoc)} で宣言）を、宣言より前の${use}で使っています。最初に使う所から宣言までが 1 つの単位になりました。${unitText}`,
      };
    }
    const userNote = h.user?.name
      ? h.user.movable
        ? `\`${h.user.name}\` は、${name} の宣言までの間では使われていません。`
        : `\`${h.user.name}\` は、${name} の宣言までの間でも使われています。`
      : "";
    return {
      ...base,
      kind: "hoisted-declaration",
      loc: h.user?.loc ?? f.loc,
      facts,
      message: `${name}（${lineOf(h.declLoc)} で宣言）を、宣言より前の${use}で使っています。${userNote}最初に使う所から宣言までが 1 つの単位になりました。${unitText}`,
    };
  });
  if (!hoisted.length && f.extendedBy?.reason === "hoisted") {
    hoisted.push({
      ...base,
      kind: "hoisted-hook-value",
      loc: f.loc,
      facts: { variable: at(f.extendedBy.hoisted, f.extendedBy.loc), usedBy: null, unit },
      message: `hook の戻り値 \`${f.extendedBy.hoisted}\`（${end} で宣言）を、宣言より前のクロージャで使っています。${unitText}`,
    });
  }

  // 値ごと
  const roots = f.roots ?? [];
  // Associate reports by the actual dropped scope, even when several
  // scopes share source lines or the affected bindings have different names.
  if (roots.length && hoisted.length)
    unit.referencesBeforeDeclaration = hoisted.map(({ facts, loc }) =>
      at(facts.variable.name, loc),
    );
  if (roots.length || hoisted.length) {
    return [
      ...hoisted,
      ...roots.map((r) => {
        const name = `\`${r.name}\``;
        const crossed = r.hooks.map((h) => `\`${h.name}\`（${lineOf(h.loc)}）`);
        const where = r.endpoints.map((e) => `\`${e.what}\`（${lineOf(e.loc)}）`);
        const through = r.via?.length
          ? `（${r.via.map((n) => `\`${n}\``).join(" → ")} を通して）`
          : "";
        const facts = {
          value: at(r.name, r.loc),
          hooks: r.hooks.map((h) => at(h.name, h.loc)),
          passedTo: r.endpoints.map((e) => ({ call: e.what, line: e.loc?.line ?? null })),
          via: r.via ?? [],
          unit,
        };
        if (r.isRef) {
          return {
            ...base,
            kind: "ref-across-hooks",
            loc: r.loc,
            facts: { ...facts, directUser: r.via?.at(-1) ?? null },
            message: `${name}（${lineOf(r.loc)}、\`useRef\`）を使う関数が${through}、${listUpTo(where, 3)} で呼ばれるか渡されています。Compiler は、そこで ${name} が書き換えられるかもしれないとみなし、\`useRef\` ごと単位に入れました。${unitText}`,
          };
        }
        if (r.restParam) {
          return {
            ...base,
            kind: "rest-param-across-hooks",
            loc: r.loc,
            facts,
            message: `引数の残り ${name}（${lineOf(r.loc)}、\`{ …, ...${r.name} }\`）は、関数の入口で作る新しい object で、frozen ではありません。hook ${listUpTo(crossed, 3)} をまたいだ後で、${listUpTo(where, 3)} に渡され、書き換えられるかもしれないとされています。${unitText}`,
          };
        }
        const value = `${name}（${lineOf(r.loc)}）`;
        const passed = through ? `${value}を使う関数が${through}` : `${value}が`;
        const message = `${passed} hook ${listUpTo(crossed, 3)} をまたいだ後で、${listUpTo(where, 3)} に渡されています。Compiler はここで ${name} が書き換えられる可能性があると判断しました。`;
        const blocker = r.hooks.find((h) => h.usesRoot);
        if (!blocker) {
          const reads = [...new Set(r.hooks.flatMap((h) => h.reads))].sort((a, b) => a.id - b.id);
          const declarations = reads.map((c) => `\`${c.name}\`（${lineOf(c.loc)}）`);
          const note = reads.length
            ? `間の hook が読む宣言は ${listUpTo(declarations, 3)} です。`
            : "";
          return {
            ...base,
            kind: "unfrozen-across-hooks",
            loc: r.loc,
            facts: { ...facts, hookReads: reads.map((c) => at(c.name, c.loc)) },
            message: `${message}${note}間の hook の引数から ${name} への依存は確認できませんでした。${unitText}`,
          };
        }
        return {
          ...base,
          kind: "unfrozen-hook-input",
          loc: r.loc,
          facts: { ...facts, dependentHook: at(blocker.name, blocker.loc) },
          message: `${message}hook \`${blocker.name}\`（${lineOf(blocker.loc)}）の引数が直接または間接に ${name} を参照しています。${unitText}`,
        };
      }),
    ];
  }

  // 原因の値が見つからないとき
  return [
    {
      ...base,
      kind: "unexplained",
      loc: f.loc,
      facts: { unit },
      message: `${unitText} この単位を伸ばした値を、lint が特定できませんでした（中の hook: ${listUpTo(hooks, 5)}）。`,
    },
  ];
}

/* ------------------------------------------------------------------ no-bailout の原因 */

const containsNode = (fnPath: Fn, types: string[]) => {
  let found = false;
  fnPath.traverse({
    enter(p) {
      if (types.includes(p.node.type)) {
        found = true;
        p.stop();
      }
    },
  });
  return found;
};

/**
 * 関数宣言を、宣言より前で使っている所。
 * 使っているのが `const x = () => …` で、x を宣言より前で使っていなければ、x を宣言より後ろに移せる。
 */
function hoistedFunctionUses(fnPath: Fn) {
  const out: { name: string; declLine: number; useLine: number; user: string; movable: boolean }[] =
    [];
  const body = fnPath.get("body");
  if (!body.isBlockStatement()) return out;
  for (const stmt of body.get("body")) {
    if (!stmt.isFunctionDeclaration() || !stmt.node.id) continue;
    const name = stmt.node.id.name;
    const declStart = stmt.node.start!;
    const early =
      (stmt.scope.parent?.getBinding(name) ?? stmt.scope.getBinding(name))?.referencePaths.filter(
        (r) => r.node.start! < declStart,
      ) ?? [];
    if (!early.length) continue;
    const ref = early.sort((a, b) => a.node.start! - b.node.start!)[0];
    let top = ref;
    while (top.parentPath && top.parentPath !== body) top = top.parentPath;
    let user = null;
    let movable = false;
    if (top.isVariableDeclaration() && top.node.declarations.length === 1) {
      const d = top.node.declarations[0];
      if (
        d.id.type === "Identifier" &&
        (d.init?.type === "ArrowFunctionExpression" || d.init?.type === "FunctionExpression")
      ) {
        user = d.id.name;
        const refs = top.scope.getBinding(user)?.referencePaths ?? [];
        movable = !refs.some((r) => r.node.start! < declStart);
      }
    }
    out.push({
      name,
      declLine: stmt.node.loc!.start.line,
      useLine: ref.node.loc!.start.line,
      user: user ?? "使う所",
      movable: movable && !!user,
    });
  }
  return out;
}

/** Compiler のエラー → 種類と、見つかったこと（{kind, detail, facts}） */
function compileFinding(out: Failure, fnPath?: Fn) {
  const msg = out.message ?? "";
  if (out.category === "IncompatibleLibrary") {
    const api = msg.match(/`([A-Za-z0-9_.]+)\(\)`/g)?.map((x) => x.slice(1, -3)) ?? [];
    const watch = /`watch\(\)`/.test(msg);
    return {
      kind: "incompatible-library",
      facts: { api: watch ? "watch" : (api[0] ?? null) },
      detail: watch
        ? "react-hook-form の `watch()` を使っています。Compiler は、これを安全にメモ化できないので、関数ごとコンパイルしませんでした。"
        : `\`${api[0] ?? "このライブラリの hook"}\` を使っています。中で値を書き換える作りのライブラリなので、Compiler は関数ごとコンパイルしませんでした。`,
    };
  }
  if (out.category === "MemoDependencies" || /memoization dependencies/.test(out.reason)) {
    const extra = msg.match(/Unnecessary dependency `([^`]+)`/)?.[1];
    const missing = msg.match(/Missing dependency `([^`]+)`/)?.[1];
    if (extra)
      return {
        kind: "memo-extra-dependency",
        facts: { dependency: extra },
        detail: `手動メモの deps に、本体で使っていない \`${extra}\` があります。`,
      };
    if (missing)
      return {
        kind: "memo-missing-dependency",
        facts: { dependency: missing },
        detail: `手動メモの deps に、本体で使っている \`${missing}\` がありません。今は、最初に作ったときの古い \`${missing}\` を使い続けています。`,
      };
  }
  if (
    out.category === "PreserveManualMemo" ||
    /memoization could not be preserved/i.test(`${out.reason} ${msg}`)
  ) {
    return {
      kind: "memo-not-preserved",
      facts: {},
      detail:
        "手動メモの deps が、Compiler が推論した依存と合いません（多くは、本体で使っている値が deps に足りない）。",
    };
  }
  if (out.category === "Refs" && /Passing a ref to a function/.test(msg)) {
    return {
      kind: "ref-passed-to-function",
      facts: {},
      detail: "render 中に、ref を普通の関数（hook でない関数）に渡しています。",
    };
  }
  if (out.category === "Refs") {
    return {
      kind: "ref-in-render",
      facts: {},
      detail: "render 中に、ref の `.current` を読み書きしています。",
    };
  }
  if (out.category === "Immutability" && out.hint && /end in "Ref"/.test(out.hint)) {
    const v = msg.match(/`([^`]+)` cannot be modified/)?.[1] ?? null;
    return {
      kind: "unrecognized-ref",
      facts: { variable: v },
      detail: `\`${v ?? "値"}\` の \`.current\` を書き換えています。名前が Ref で終わらないので、Compiler は ref と見分けず、props や hook の引数の書き換えとみなしました。`,
    };
  }
  if (out.category === "Immutability") {
    return {
      kind: "frozen-value-mutated",
      facts: {},
      detail: "props、hook の引数や戻り値、hook や JSX に渡した値を書き換えています。",
    };
  }
  if (/Handle (get|set) functions in ObjectExpression/.test(out.reason)) {
    return {
      kind: "unsupported-syntax",
      facts: { syntax: "object-accessor" },
      detail: "object の getter / setter を使っています。Compiler はこれを扱えません。",
    };
  }
  if (fnPath && /hoisted function references/i.test(out.reason)) {
    const uses = hoistedFunctionUses(fnPath);
    if (uses.length) {
      const u = uses[0];
      const note = u.movable
        ? `\`${u.user}\` は、宣言までの間では使われていません。`
        : u.user !== "使う所"
          ? `\`${u.user}\` は、宣言までの間でも使われています。`
          : "";
      return {
        kind: "used-before-declaration",
        facts: {
          variable: { name: u.name, line: u.declLine },
          usedBy: {
            name: u.user === "使う所" ? null : u.user,
            line: u.useLine,
            usedBeforeDeclaration: !u.movable,
          },
        },
        detail: `関数 \`${u.name}\`（L${u.declLine} で宣言）を、宣言より前の ${u.user === "使う所" ? "所" : `\`${u.user}\``}（L${u.useLine}）で使っています。${note}`,
      };
    }
  }
  if (/^\[hoisting\]/.test(out.reason)) {
    const v = (msg.match(/Identifier (\w+?)\$\d+ is undefined/) ?? [])[1] ?? null;
    return {
      kind: "used-before-declaration",
      facts: { variable: { name: v, line: null }, usedBy: null },
      detail: `${v ? `\`${v}\`` : "変数"} を、宣言より前で使っています。`,
    };
  }
  if (
    /class/i.test(out.reason) ||
    (fnPath && containsNode(fnPath, ["ClassDeclaration", "ClassExpression"]))
  ) {
    return {
      kind: "unsupported-syntax",
      facts: { syntax: "class-in-function" },
      detail: "component / hook の中で class を宣言しています。Compiler はこれを扱えません。",
    };
  }
  if (
    fnPath &&
    containsNode(fnPath, ["TryStatement"]) &&
    /optional|try|value block/i.test(`${out.reason} ${msg}`)
  ) {
    return {
      kind: "unsupported-syntax",
      facts: { syntax: "try-value-block" },
      detail:
        "try の中で、条件式や `?.`、`??` を使っています。この版の Compiler はこれを扱えません。",
    };
  }
  return { kind: "compiler-error", facts: {}, detail: "" };
}

/* ------------------------------------------------------------------ AST: compilation and hook contracts */

// 型の構文の外で変数名を探し、Compiler の結果とは元の関数の位置で照合する。
const TYPE_WRAPPERS = new Set([
  "TSAsExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "ParenthesizedExpression",
]);

function outerExpression(p: NodePath): NodePath {
  while (p.parentPath && TYPE_WRAPPERS.has(p.parent.type)) p = p.parentPath;
  return p;
}

function isValueBranch(p: NodePath) {
  const parent = p.parentPath;
  if (!parent) return false;
  return (
    (parent.isConditionalExpression() && parent.node.test !== p.node) ||
    (parent.isLogicalExpression() &&
      (parent.node.operator !== "&&" || parent.node.right === p.node))
  );
}

function isWrapper(callee: t.CallExpression["callee"]) {
  return callee.type === "Identifier"
    ? WRAPPERS.has(callee.name)
    : callee.type === "MemberExpression" &&
        callee.property.type === "Identifier" &&
        WRAPPERS.has(callee.property.name);
}

function bindingExpression(p: NodePath) {
  let cur = outerExpression(p);
  while (cur.parentPath) {
    const parent = cur.parentPath;
    const wrapped =
      parent.isCallExpression() &&
      parent.node.arguments[0] === cur.node &&
      isWrapper(parent.node.callee);
    if (!isValueBranch(cur) && !wrapped) break;
    cur = outerExpression(parent);
  }
  return cur;
}

function functionName(p: Fn, expression = bindingExpression(p)) {
  const own = "id" in p.node ? p.node.id?.name : undefined;
  if (isHookName(own) || isComponentName(own)) return own;
  const parent = expression.parentPath;
  if (parent?.isVariableDeclarator() && parent.node.id.type === "Identifier")
    return parent.node.id.name;
  return objectKeyName(expression) ?? own;
}

const objectKeyName = (p: NodePath) => {
  const parent = p.parentPath;
  if (parent?.isObjectProperty() && parent.node.value === p.node) {
    const k = parent.node.key;
    return k.type === "Identifier" ? k.name : k.type === "StringLiteral" ? k.value : null;
  }
  return null;
};

const isTopLevel = (p: NodePath) => {
  let cur = p.parentPath;
  while (cur && !cur.isProgram()) {
    if (cur.isFunction()) return false;
    cur = cur.parentPath;
  }
  return true;
};

function resolveImport(spec: string, aliases: Project["aliases"]) {
  if (REACT_MODULES.has(spec)) return "react";
  if (spec.startsWith(".")) return "app";
  for (const prefix of Object.keys(aliases)) if (spec.startsWith(prefix)) return "app";
  return "library";
}

function destructuringViolation(result: NodePath) {
  const parent = result.parent;
  if (parent.type === "ExpressionStatement") return;
  if (parent.type !== "VariableDeclarator" || parent.init !== result.node)
    return { node: result.node, kind: "destructure-result" };
  const { id } = parent;
  if (id.type === "Identifier") return { node: id, kind: "destructure-result" };
  const rest = (
    id.type === "ObjectPattern" ? id.properties : id.type === "ArrayPattern" ? id.elements : []
  ).find((item) => item?.type === "RestElement");
  if (rest) return { node: rest, kind: "rest-result" };
}

// A computed property is only traceable when its key is a literal.
function staticKey(node: t.ObjectProperty | t.MemberExpression | t.OptionalMemberExpression) {
  const key = "key" in node ? node.key : node.property;
  if (!node.computed && key.type === "Identifier") return key.name;
  if (key.type === "StringLiteral" || key.type === "NumericLiteral") return String(key.value);
}

// Consume only the properties that were added by local object/array literals.
// Once the path is empty, reading items.length no longer passes items itself.
function projectedBinding(id: t.Node | null | undefined, keys: (string | undefined)[]) {
  while (id && id.type !== "Identifier") {
    if (id.type === "AssignmentPattern") {
      id = id.left;
      continue;
    }
    const key = keys.pop();
    if (key === undefined) return;
    if (id.type === "ObjectPattern") {
      id = id.properties.find(
        (p): p is t.ObjectProperty => p.type === "ObjectProperty" && staticKey(p) === key,
      )?.value;
    } else if (id.type === "ArrayPattern" && /^\d+$/.test(key)) {
      id = id.elements[Number(key)];
    } else return;
  }
  return id;
}

function analyzeFile(
  babel: typeof Babel,
  file: string,
  ast: t.File,
  { contracts, aliases, outcomes }: Pick<Project, "contracts" | "aliases"> & { outcomes: Outcomes },
) {
  const findings: Finding[] = [];
  const imports = new Map<string, { kind: string; module: string; imported: string }>(); // local name → {kind, module, imported}
  for (const node of ast.program.body) {
    if (node.type !== "ImportDeclaration") continue;
    const spec = node.source.value;
    const kind = resolveImport(spec, aliases);
    for (const s of node.specifiers) {
      const imported =
        s.type === "ImportSpecifier"
          ? s.imported.type === "Identifier"
            ? s.imported.name
            : s.imported.value
          : s.type === "ImportDefaultSpecifier"
            ? "default"
            : "*";
      imports.set(s.local.name, { kind, module: spec, imported });
    }
  }
  const reportedNoContract = new Set<string>();
  const failedFunctions = new Map<string, Fn>();

  const calleeOf = (call: NodePath<t.CallExpression>): Callee | null => {
    const c = call.node.callee;
    const imported = (name: string) =>
      call.scope.getBinding(name)?.kind === "module" ? imports.get(name) : undefined;
    if (c.type === "Identifier") {
      const imp = imported(c.name);
      return imp && imp.imported !== "*"
        ? { ...imp, name: imp.imported === "default" ? c.name : imp.imported }
        : { kind: "local", name: c.name };
    }
    if (
      c.type === "MemberExpression" &&
      !c.computed &&
      c.object.type === "Identifier" &&
      c.property.type === "Identifier"
    ) {
      const imp = imported(c.object.name);
      if (imp && imp.imported === "*")
        return { ...imp, imported: c.property.name, name: c.property.name };
      // import { Toast } from '…' の Toast.useToastManager() など
      if (imp)
        return {
          ...imp,
          imported: `${imp.imported === "default" ? c.object.name : imp.imported}.${c.property.name}`,
          member: c.property.name,
          name: c.property.name,
        };
      return { kind: "member", name: c.property.name };
    }
    return null;
  };
  const contractFor = (callee: Callee): Contract | null | undefined => {
    if (callee.kind === "react") return REACT_CONTRACTS[callee.name] ?? { returns: "stable" };
    // An explicit contract also applies to relative and aliased app imports.
    // Other hooks from the same app module still belong to the app.
    if (callee.kind === "app" || callee.kind === "library") {
      const keys = [
        `${callee.module}#${callee.imported}`,
        callee.member && `${callee.module}#${callee.member}`,
        ...(callee.kind === "library" ? [callee.imported, callee.member] : []),
      ].filter(Boolean);
      for (const k of keys) if (k && contracts[k]) return contracts[k];
      if (callee.kind === "library") return null;
    }
    return undefined; // アプリの hook は、その定義のファイルで検査する
  };

  function resultUsed(result: NodePath) {
    if (result.parentPath?.isExpressionStatement()) return false;
    const parent = result.parent;
    if (parent.type === "VariableDeclarator" && parent.id.type === "Identifier")
      return result.scope.getBinding(parent.id.name)?.referenced;
    return true;
  }

  function references(scope: Scope, id: t.Node | undefined | null, fnPath: Fn) {
    if (id?.type !== "Identifier") return [];
    const binding = scope.getBinding(id.name);
    if (!binding) return [];
    const firstWrite = binding.constantViolations.reduce(
      (start, write) => Math.min(start, write.node.start!),
      Infinity,
    );
    return binding.referencePaths.filter(
      (ref) =>
        ref.node.start! >= binding.path.node.end! &&
        ref.node.start! < firstWrite &&
        ref.getFunctionParent() === fnPath,
    );
  }

  // 分割後も、個別に unstable と契約された要素には入力の検査が必要。
  function checkDestructuredInputs(
    result: NodePath,
    props: Record<string, Contract>,
    hook: string,
    fnPath: Fn,
    name: string,
  ) {
    if (!result.parentPath?.isVariableDeclarator()) return;
    const { id } = result.parentPath.node;
    if (id.type !== "ObjectPattern" && id.type !== "ArrayPattern") return;
    for (const [i, entry] of (id.type === "ObjectPattern"
      ? id.properties
      : id.elements
    ).entries()) {
      if (!entry) continue;
      let key: string | number | undefined = i;
      let binding: t.Node = entry;
      if (entry.type === "ObjectProperty") {
        key = staticKey(entry);
        binding = entry.value;
      }
      const prop = key == null ? props["*"] : (props[key] ?? props["*"]);
      if (prop?.returns !== "unstable") continue;
      if (binding.type === "AssignmentPattern") binding = binding.left;
      const suffix = id.type === "ArrayPattern" ? `[${key}]` : `.${key ?? "*"}`;
      checkHookInputs(references(result.scope, binding, fnPath), hook, fnPath, name, prop, suffix);
    }
  }

  // 同じ参照が渡る経路だけをたどる。子の props やコールバック内の参照、
  // プロパティの読み取りや計算の結果には、元の値の契約を引き継がない。
  function checkHookInputs(
    roots: NodePath[],
    hook: string,
    fnPath: Fn,
    name: string,
    contract: Contract,
    suffix = "",
  ) {
    const source = `${hook}()${suffix}`;
    const reason = contract.reason ? `（${contract.reason}）` : "";
    const pending = roots.map((ref) => ({ ref, path: [] as (string | undefined)[] }));
    const reported = new Set<t.Node>();
    const visited = new Set<string>();
    for (const { ref, path } of pending) {
      const keys = [...path];
      let value = outerExpression(ref);
      while (value !== fnPath) {
        const parent = value.parentPath!;
        if (parent.isVariableDeclarator() && parent.node.init === value.node) {
          const id = projectedBinding(parent.node.id, keys);
          if (!id) break;
          const key = id.start + ":" + JSON.stringify(keys);
          if (visited.has(key)) break;
          visited.add(key);
          for (const use of references(parent.scope, id, fnPath))
            pending.push({ ref: use, path: keys });
          break;
        }
        // Track the path from the enclosing container back to the original reference.
        if (parent.isObjectProperty() && parent.node.value === value.node) {
          keys.push(staticKey(parent.node));
          value = outerExpression(parent.parentPath!);
          continue;
        }
        if (parent.isArrayExpression()) {
          const index = Number(value.key);
          const unknown = parent.node.elements
            .slice(0, index)
            .some((item) => item?.type === "SpreadElement");
          keys.push(unknown ? undefined : String(index));
          value = outerExpression(parent);
          continue;
        }
        if (
          (parent.isMemberExpression() || parent.isOptionalMemberExpression()) &&
          parent.node.object === value.node
        ) {
          const key = staticKey(parent.node);
          if (key === undefined || key !== keys.pop()) break;
          value = outerExpression(parent);
          continue;
        }
        if (parent.isObjectExpression() || isValueBranch(value) || parent.isSpreadElement()) {
          value = outerExpression(parent);
          continue;
        }

        const target =
          parent.isCallExpression() && parent.node.callee !== value.node
            ? calleeOf(parent)?.name
            : null;
        const forwarded =
          isHookName(name) &&
          (parent.isReturnStatement() ||
            (parent === fnPath &&
              fnPath.isArrowFunctionExpression() &&
              fnPath.node.body === value.node));
        if ((!isHookName(target) && !forwarded) || reported.has(parent.node)) break;
        reported.add(parent.node);
        const loc = ref.node.loc!.start;
        const receiver = forwarded ? name : target;
        findings.push({
          rule: "no-unstable-hook-input",
          kind: forwarded ? "forwarded-by-hook" : "used-as-input",
          file,
          loc: { line: loc.line, column: loc.column },
          function: name,
          facts: { hook, receiver },
          message: forwarded
            ? `\`${source}\` は毎回参照が変わります${reason}。\`${receiver}\` がその参照を呼び出し元に返しています。`
            : `\`${source}\` は毎回参照が変わります${reason}。\`${receiver}\` の入力にその参照を使っています。`,
        });
        break;
      }
    }
  }

  babel.traverse(ast, {
    Function(fnPath) {
      const key = locKey(fnPath.node.loc?.start);
      const out = outcomes.get(key);
      if (out?.kind === "error") failedFunctions.set(key, fnPath);
      if (!isTopLevel(fnPath)) return;
      const expression = bindingExpression(fnPath);
      const ownName = functionName(fnPath, expression);
      const anonymousDefault = !ownName && expression.parentPath?.isExportDefaultDeclaration();
      if (!anonymousDefault && !isHookName(ownName) && !isComponentName(ownName)) return;
      const name = ownName ?? "(anonymous)";
      // Check how a hook result is received, independently of Compiler selection.
      fnPath.traverse({
        Function(inner) {
          inner.skip(); // 入れ子の関数の中の呼び出しは見ない（hook は関数の本体で呼ぶ）
        },
        CallExpression(call) {
          const callee = calleeOf(call);
          if (!callee || !isHookName(callee.name)) return;
          const c = contractFor(callee);
          if (c === undefined) return;
          const result = outerExpression(call);
          if (c === null) {
            if (
              !resultUsed(result) ||
              reportedNoContract.has(`${callee.module}#${callee.imported}`)
            )
              return;
            reportedNoContract.add(`${callee.module}#${callee.imported}`);
            const l = call.node.loc?.start;
            findings.push({
              rule: "require-hook-contract",
              kind: "library-hook",
              file,
              loc: l && { line: l.line, column: l.column },
              function: name,
              facts: {
                hook: callee.name,
                module: callee.module,
                contractKey: `${callee.module}#${callee.imported}`,
              },
              message: `ライブラリの hook \`${callee.name}\`（${callee.module}）に契約がありません（契約のキー: "${callee.module}#${callee.imported}"）。戻り値が安定するかを判定できません。`,
            });
            return;
          }
          if (c.returns !== "unstable") return;
          if (c.props && Object.keys(c.props).length) {
            const violation = destructuringViolation(result);
            if (!violation) {
              checkDestructuredInputs(result, c.props, callee.name, fnPath, name);
              return;
            }
            const { node, kind } = violation;
            const loc = node.loc!.start;
            const reason = c.reason ?? "戻り値の参照が毎回変わる";
            findings.push({
              rule: "require-hook-destructuring",
              kind,
              file,
              loc: { line: loc.line, column: loc.column },
              function: name,
              facts: { hook: callee.name, reason },
              message:
                kind === "rest-result"
                  ? `\`${callee.name}\` の戻り値を \`...rest\` でまとめると、毎回新しい参照が作られます。`
                  : `\`${callee.name}\` の戻り値を分割せずに受け取っています（${reason}）。`,
            });
          } else {
            checkHookInputs([result], callee.name, fnPath, name, c);
          }
        },
      });
    },
  });

  // bailout の判定は Compiler の結果だけを使う。AST は関数名と原因の説明を補うために使う。
  for (const [key, out] of outcomes) {
    if (out.kind !== "error") continue;
    const fnPath = failedFunctions.get(key);
    const name = (fnPath && functionName(fnPath)) ?? out.fnName ?? "(anonymous)";
    const { kind, detail, facts } = compileFinding(out, fnPath);
    findings.push({
      rule: "no-bailout",
      kind,
      file,
      loc: out.loc ?? out.start,
      function: name,
      facts: {
        ...facts,
        reason: out.reason,
        compilerMessage: out.message ?? null,
        hint: out.hint ?? null,
      },
      message: `\`${name}\` のコンパイルに失敗しました（${out.reason}${out.message && out.message !== out.reason ? `: ${out.message}` : ""}${out.hint ? `。${out.hint}` : ""}）。${detail}`,
    });
  }

  return findings;
}

/* ------------------------------------------------------------------ 本体 */

function createMemoLint({
  babel,
  contracts = {},
  aliases = {},
  compilerVersion,
}: { babel: typeof Babel; compilerVersion?: string } & Partial<
  Pick<Project, "aliases" | "contracts">
>) {
  const detector = createDetector({ compilerVersion });
  const outcomesByFile = new Map<string, Outcomes>();
  const logger: Logger = {
    logEvent(filename, event) {
      detector.logger.logEvent(filename, event);
      if (!event.fnLoc?.start) return;
      const file = path.resolve(filename);
      if (!outcomesByFile.has(file)) outcomesByFile.set(file, new Map());
      const outcomes = outcomesByFile.get(file)!;
      const { line, column } = event.fnLoc.start;
      const key = locKey(event.fnLoc.start);
      if (event.kind === "CompileSuccess") outcomes.set(key, { kind: "success" });
      else if (event.kind === "CompileSkip") outcomes.set(key, { kind: "skip" });
      else if (
        event.kind === "CompileError" ||
        event.kind === "PipelineError" ||
        event.kind === "CompileUnexpectedThrow"
      ) {
        const d = event.detail?.options ?? event.detail ?? {};
        const err = (d.details ?? []).find((x) => x.kind === "error");
        const hint = (d.details ?? []).find((x) => x.kind === "hint")?.message ?? null;
        const l = err?.loc?.start ?? d.loc?.start ?? null;
        const prev = outcomes.get(key);
        // CompileError（診断つき）を、CompileUnexpectedThrow / PipelineError（文字列だけ）より優先する
        if (prev?.kind !== "success" && !(prev?.kind === "error" && prev.fromDiagnostic)) {
          outcomes.set(key, {
            kind: "error",
            start: { line, column },
            fnName: event.fnName,
            fromDiagnostic: event.kind === "CompileError",
            category: d.category ?? null,
            reason: d.reason ?? event.data ?? event.kind,
            message: err?.message ?? d.description ?? null,
            hint,
            loc: l && { line: l.line, column: l.column },
          });
        }
      }
    },
    debugLogIRs(v) {
      detector.logger.debugLogIRs(v);
    },
  };

  function result({ files = [], astFor }: { files?: string[]; astFor: (file: string) => t.File }) {
    const findings: Finding[] = [];
    const loops = new Map<string, t.SourceLocation[]>(); // file → [{start, end}]
    const loopRanges = (file: string) => {
      if (!loops.has(file)) {
        const ranges: t.SourceLocation[] = [];
        const ast = astFor(file);
        babel.traverse(ast, {
          Loop(p) {
            ranges.push(p.node.loc!);
          },
        });
        loops.set(file, ranges);
      }
      return loops.get(file)!;
    };
    const before = (a: Position, b: Position) =>
      a.line < b.line || (a.line === b.line && a.column <= b.column);
    const detected = detector.result();
    for (const f of detected.findings) {
      const file = f.file ? path.resolve(f.file) : f.file;
      const inLoop = (loc: Position | null) =>
        !!(file && loc && loopRanges(file).some((r) => before(r.start, loc) && before(loc, r.end)));
      findings.push(...droppedMemoFindings({ ...f, file }, { inLoop }));
    }
    if (!files.length) return { findings };
    for (const file of files.map((f) => path.resolve(f))) {
      const outcomes: Outcomes = outcomesByFile.get(file) ?? new Map();
      findings.push(...analyzeFile(babel, file, astFor(file), { contracts, aliases, outcomes }));
    }
    findings.sort(
      (a, b) =>
        (a.file ?? "").localeCompare(b.file ?? "") || (a.loc?.line ?? 0) - (b.loc?.line ?? 0),
    );
    return { findings };
  }

  return { logger, result };
}

function formatFinding(f: Finding) {
  return f.message;
}

export { createMemoLint, formatFinding, REACT_CONTRACTS, RULES };
