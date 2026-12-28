// npm run build && node scripts/bench-compiler.mjs
// Vary function size independently from the total amount of work in a module.
import assert from "node:assert/strict";
import { compileSource } from "../dist/compile.js";

function panel(index, size, update) {
  const lines = [`export function Panel${index}({data, save}) {`];
  // A write to a captured local activates reassignment analysis. The
  // increment runs synchronously during render and never escapes.
  if (update) lines.push("let count=0; const increment=()=>count++; increment();");
  for (let i = 0; i < size; i++) {
    lines.push(
      `const item${i} = data.x${i} ?? {};`,
      `const go${i} = async () => { if (item${i}.ok) await save(item${i}) };`,
      `const label${i} = item${i}.visible && item${i}.title || "-";`,
    );
  }
  lines.push(update ? "return <main>{count}" : "return <main>");
  for (let i = 0; i < size; i++) lines.push(`<button onClick={go${i}}>{label${i}}</button>`);
  lines.push("</main>", "}");
  return lines.join("\n") + "\n";
}

function measure(items, functions, update) {
  const source = Array.from({ length: functions }, (_, i) =>
    panel(i, items / functions, update),
  ).join("");
  const times = [];
  for (let run = 0; run < 3; run++) {
    const start = performance.now();
    const { events } = compileSource("fixture.tsx", source);
    times.push(performance.now() - start);
    assert.equal(events.length, functions);
    assert.ok(events.every((e) => e.kind === "CompileSuccess"));
  }
  return {
    items,
    functions,
    update,
    bytes: source.length,
    medianMs: Math.round(times.sort((a, b) => a - b)[1]),
  };
}

console.table([
  measure(128, 1, false),
  ...[16, 32, 64, 128].map((n) => measure(n, 1, true)),
  ...[2, 4, 8].map((n) => measure(128, n, true)),
]);
