import type ts from "typescript";
import type { Config, Target } from "./inventory.js";
import type { Project } from "./project.js";
import type { EventLocation } from "./compile.js";
import { unselectedTargets } from "./compile.js";
import { configFor, targetsIn } from "./inventory.js";
import { loadProgram } from "./types.js";

// A JSX tag can identify a component in another module, even one that
// returns null. Check it when both transforms are known, in either order.
export function createCoverage(project: Project) {
  const sources = new Map<string, string>();
  const locations = new Map<string, EventLocation[]>();
  const programs = new Map<
    Config | undefined,
    { program: ts.Program; targets: Map<string, Target[]> }
  >();
  const importers = new Map<string, Set<string>>();

  function targets(file: string) {
    const config = configFor(project, file);
    let cached = programs.get(config);
    if (!cached?.program.getSourceFile(file)) {
      const program = loadProgram(config, file, cached?.program, (path) => sources.get(path));
      cached = { program, targets: new Map() };
      programs.set(config, cached);
    }
    if (!cached.targets.has(file)) cached.targets.set(file, targetsIn(cached.program, file));
    return cached.targets.get(file)!;
  }

  return (filename: string, text: string, events: EventLocation[]) => {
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
      importers.get(target.file)!.add(filename);
    }
    for (const user of importers.get(filename) ?? []) {
      candidates.push(...targets(user).filter((target) => target.file === filename));
    }
    const active = candidates.filter((target) => locations.has(target.file));
    return unselectedTargets(active, locations);
  };
}
