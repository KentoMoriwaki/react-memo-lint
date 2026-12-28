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

// Rename just the selected bindings, preserving the original initializer,
// the property keys, and the source positions of sibling bindings.
function replacement(source, s, bindings) {
  const offsets = [[0, s.node.start]];
  let text = "",
    cursor = s.node.start;
  for (const { id, name, raw, shorthand } of bindings) {
    text += source.slice(cursor, id.start);
    if (shorthand) text += name + ": ";
    offsets.push([text.length, id.start]);
    text += raw;
    cursor = id.start + name.length;
    offsets.push([text.length, cursor]);
  }
  text += source.slice(cursor, s.node.end);
  if (!text.endsWith(";")) text += ";";
  offsets.push([text.length, null]);
  for (const { declaration } of bindings) text += "\n" + declaration;
  return { bindings, offsets, replacement: text };
}

function candidates(st, names) {
  const out = [];
  for (const s of st) {
    if (!s.movable || s.node.declarations?.length !== 1) continue;
    const { id } = s.node.declarations[0];
    function add(id, shorthand = false) {
      if (id?.type === "Identifier" && names.has(id.name)) out.push({ s, id, shorthand });
    }
    if (id.type === "ObjectPattern") {
      // A later default or computed key can read an earlier binding
      // before the appended conversion would run.
      if (
        id.properties.some(
          (p) => p.type !== "ObjectProperty" || p.computed || p.value.type !== "Identifier",
        )
      )
        continue;
      for (const p of id.properties) add(p.value, p.shorthand);
    } else if (id.type === "ArrayPattern") {
      if (id.elements.some((item) => item && item.type !== "Identifier")) continue;
      for (const item of id.elements) add(item);
    } else add(id);
  }
  return out;
}

// The temporary preserves single evaluation and lets us verify the
// original producer separately from the cheap conversion.
export function primitiveCuts(file, source, { fn, st }, names) {
  const cuts = new Map();
  const targets = candidates(st, names);
  if (!targets.length) return cuts;
  const program = programFor(file, source);
  const { strict, strictNullChecks } = program.getCompilerOptions();
  if (!(strictNullChecks ?? strict)) return cuts;
  const sf = program.getSourceFile(file);
  if (!sf) return cuts;
  const checker = program.getProject().checker;
  const types = checker.getTypeAtLocation(
    targets.map(({ id }) => getTokenAtPosition(sf, id.start)),
  );
  const byStatement = new Map();
  for (const [i, { s, id, shorthand }] of targets.entries()) {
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
    const bindings = byStatement.get(s) ?? [];
    bindings.push({ id, name: id.name, shorthand, raw, declaration });
    byStatement.set(s, bindings);
  }
  for (const [s, bindings] of byStatement) cuts.set(s, replacement(source, s, bindings));
  return cuts;
}
