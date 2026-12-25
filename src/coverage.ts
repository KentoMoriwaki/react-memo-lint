import { API } from "typescript/sync";
import { createFileSystemLayer } from "typescript/fs";
import type { Target } from "./inventory.js";
import type { Project } from "./project.js";
import type { EventLocation } from "./compile.js";
import { unselectedTargets } from "./compile.js";
import { targetsIn } from "./inventory.js";
import { configFor, programOptions, readConfigs, type Config } from "./types.js";

export interface BuildInput {
  source: string;
  locations: EventLocation[];
}

// Wait for all transforms so each Program sees earlier plugins' changes,
// including those in modules imported before their own transform ran.
export function checkCoverage(project: Project, inputs: ReadonlyMap<string, BuildInput>) {
  using api = new API();
  const configs = readConfigs(api, project);
  const groups = new Map<Config | undefined, string[]>();
  const locations = new Map<string, EventLocation[]>();
  for (const [file, input] of inputs) {
    const config = configFor(configs, file);
    if (!groups.has(config)) groups.set(config, []);
    groups.get(config)!.push(file);
    locations.set(file, input.locations);
  }

  const targets = new Map<string, Target>();
  const entries = [...groups];
  using snapshot = api.createSnapshot({
    fileSystem: createFileSystemLayer([...inputs].map(([file, { source }]) => [file, source])),
    createPrograms: entries.map(([config, files]) => programOptions(config, files)),
  });
  for (const [i, program] of snapshot.operation.createdPrograms.entries()) {
    const [, files] = entries[i];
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
