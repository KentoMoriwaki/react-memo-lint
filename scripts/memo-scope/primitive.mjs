import { getTokenAtPosition } from "typescript/ast";
import { TypeFlags as F } from "typescript/sync";
import { programFor } from "../../dist/types.js";

function conversion(type) {
  let builtin,
    optional = false,
    literal = false;
  for (const part of type.isUnionType() ? type.getTypes() : [type]) {
    const f = part.flags;
    if (f & F.Undefined) {
      optional = true;
      continue;
    }
    if (f & F.EnumLiteral) return;
    const kind =
      f & (F.String | F.StringLiteral)
        ? "String"
        : f & (F.Number | F.NumberLiteral)
          ? "Number"
          : f & (F.Boolean | F.BooleanLiteral)
            ? "Boolean"
            : undefined;
    if (!kind || (builtin && kind !== builtin)) return;
    builtin = kind;
    if (f & (F.StringLiteral | F.NumberLiteral | F.BooleanLiteral)) literal = true;
  }
  if (builtin) return { builtin, optional, literal };
}

// Only cut recorded mutation edges, at a single const declarator. Keep
// the initializer in its own declaration so it still runs exactly once
// and we can verify its own guard, even for undefined and literal unions.
export function primitiveCuts(file, source, { fn }, mutations) {
  const cuts = new Map();
  const candidates = [...new Set(mutations.map((m) => m.a))].filter(
    (s) =>
      s.movable &&
      s.node.declarations?.length === 1 &&
      s.node.declarations[0].id.type === "Identifier",
  );
  if (!candidates.length) return cuts;
  const program = programFor(file, source);
  const { strict, strictNullChecks } = program.getCompilerOptions();
  if (!(strictNullChecks ?? strict)) return cuts;
  const sf = program.getSourceFile(file);
  if (!sf) return cuts;
  const checker = program.getProject().checker;
  const types = checker.getTypeAtLocation(
    candidates.map((s) => getTokenAtPosition(sf, s.node.declarations[0].id.start)),
  );
  for (const [i, s] of candidates.entries()) {
    const { id } = s.node.declarations[0];
    const how = types[i] && conversion(types[i]);
    if (!how || fn.scope.getBinding(how.builtin) || fn.scope.getBinding("undefined")) continue;
    const raw = id.name + "Value";
    if (source.includes(raw) || !source.startsWith(id.name, id.start)) continue;
    const { builtin, literal, optional } = how;
    const rhs =
      (optional ? raw + " === undefined ? undefined : " : "") +
      builtin +
      "(" +
      raw +
      ")" +
      (literal ? " as typeof " + raw : "");
    const declaration = "const " + source.slice(id.start, id.end) + " = " + rhs + ";";
    const first =
      source.slice(s.node.start, id.start) +
      raw +
      source.slice(id.start + id.name.length, s.node.end);
    const replacement = first + (first.endsWith(";") ? "" : ";") + "\n" + declaration;
    cuts.set(s, { raw, replacement });
  }
  return cuts;
}
