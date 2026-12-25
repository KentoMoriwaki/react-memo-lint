import { unselectedTargets } from "./compile.mjs";
import { configFor, targetsIn } from "./inventory.mjs";
import { loadProgram } from "./types.mjs";

// A JSX tag can identify a component in another module, even one that
// returns null. Check it when both transforms are known, in either order.
export function createCoverage(project) {
  const sources = new Map();
  const locations = new Map();
  const programs = new Map();
  const importers = new Map();

  function targets(file) {
    const config = configFor(project, file);
    let cached = programs.get(config);
    if (!cached?.program.getSourceFile(file)) {
      const program = loadProgram(config, file, cached?.program, (path) => sources.get(path));
      cached = { program, targets: new Map() };
      programs.set(config, cached);
    }
    if (!cached.targets.has(file)) cached.targets.set(file, targetsIn(cached.program, file));
    return cached.targets.get(file);
  }

  return (filename, text, events) => {
    if (sources.has(filename)) {
      for (const users of importers.values()) users.delete(filename);
    }
    sources.set(filename, text);
    // Never retain the Compiler's IR across transforms.
    locations.set(
      filename,
      events.map(({ fnLoc }) => ({ fnLoc })),
    );
    // Earlier plugins or HMR can supply different text from the file on disk.
    for (const [config, { program }] of programs) {
      const previous = program.getSourceFile(filename);
      if (previous && previous.text !== text) programs.delete(config);
    }
    const candidates = [...targets(filename)];
    for (const target of candidates) {
      if (target.file === filename) continue;
      if (!importers.has(target.file)) importers.set(target.file, new Set());
      importers.get(target.file).add(filename);
    }
    for (const user of importers.get(filename) ?? []) {
      candidates.push(...targets(user).filter((target) => target.file === filename));
    }
    const active = candidates.filter((target) => locations.has(target.file));
    return unselectedTargets(active, locations);
  };
}
