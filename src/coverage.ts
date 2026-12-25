import type { Config, Target } from "./inventory.js";
import type { Project } from "./project.js";
import type { EventLocation } from "./compile.js";
import { unselectedTargets } from "./compile.js";
import { configFor, targetsIn } from "./inventory.js";
import { loadProgram } from "./types.js";

export interface BuildInput {
  source: string;
  locations: EventLocation[];
}

// Wait for all transforms so each Program sees earlier plugins' changes,
// including those in modules imported before their own transform ran.
export function checkCoverage(project: Project, inputs: ReadonlyMap<string, BuildInput>) {
  const groups = new Map<Config | undefined, string[]>();
  const locations = new Map<string, EventLocation[]>();
  for (const [file, input] of inputs) {
    const config = configFor(project, file);
    if (!groups.has(config)) groups.set(config, []);
    groups.get(config)!.push(file);
    locations.set(file, input.locations);
  }

  const targets = new Map<string, Target>();
  for (const [config, files] of groups) {
    const program = loadProgram(config, files, undefined, (path) => inputs.get(path)?.source);
    for (const file of files) {
      for (const target of targetsIn(program, file)) {
        // Several JSX tags may refer to the same implementation in another module.
        if (!inputs.has(target.file)) continue;
        const key = `${target.file}:${target.line}:${target.column}`;
        if (!targets.has(key)) targets.set(key, target);
      }
    }
  }
  return unselectedTargets([...targets.values()], locations);
}
