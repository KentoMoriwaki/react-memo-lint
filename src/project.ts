import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import Ajv from "ajv";
import schema from "../react-memo.schema.json" with { type: "json" };

export const configName = "react-memo.config.json";
export const defaultManualMemoization = "selective";
const validate = new Ajv({ ownProperties: true }).compile(schema);
export const sourceExtensions = ["ts", "tsx", "mts", "cts"];
export const declarationExtensions = ["ts", "mts", "cts"];

export interface Contract {
  returns: "stable" | "unstable" | "args";
  reason?: string;
  args?: number[];
  props?: Record<string, Contract>;
}

export interface Project {
  root: string;
  directories: string[];
  manualMemoization: "forbid" | "selective";
  aliases: Record<string, string>;
  contracts: Record<string, Contract>;
  tsconfig: string[];
}
type Config = Pick<Project, "directories"> &
  Partial<Pick<Project, "aliases" | "contracts" | "manualMemoization">> & {
    tsconfig?: string | string[];
  };
const cache = new Map<string, { mtimeMs: number; project: Project }>();

function read(path: string): Project {
  const { mtimeMs } = statSync(path);
  const cached = cache.get(path);
  if (cached?.mtimeMs === mtimeMs) return cached.project;
  const root = dirname(path);
  const config: Config = JSON.parse(readFileSync(path, "utf8"));
  if (!validate(config)) {
    const { dataPath, message, params } = validate.errors![0];
    const detail =
      "additionalProperty" in params
        ? `unknown property "${params.additionalProperty}"`
        : "allowedValues" in params
          ? `expected one of ${params.allowedValues.join(", ")}`
          : message;
    throw new Error(`${path}: ${dataPath || "config"} ${detail}`);
  }
  const project = {
    root,
    directories: config.directories,
    manualMemoization: config.manualMemoization ?? defaultManualMemoization,
    tsconfig: [config.tsconfig ?? "tsconfig.json"].flat().map((file) => join(root, file)),
    contracts: config.contracts ?? {},
    aliases: Object.fromEntries(
      Object.entries(config.aliases ?? {}).map(([prefix, dir]) => [prefix, resolve(root, dir)]),
    ),
  };
  cache.set(path, { mtimeMs, project });
  return project;
}

/** The project whose config is in this directory or the closest one above it. */
export function findProject(from: string) {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const path = join(dir, configName);
    if (existsSync(path)) return read(path);
    if (dir === dirname(dir)) return undefined;
  }
}

export function loadProject(from = process.cwd()) {
  const project = findProject(from);
  if (!project) throw new Error(`No ${configName} in ${from} or above it`);
  return project;
}

/** TypeScript sources of the listed directories, without declarations. */
export function sourcePattern({ directories }: Project, root: string) {
  const locations = directories.map((dir) =>
    resolve(root, dir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  const declaration = `.*\\.d\\.(?:${declarationExtensions.join("|")})$`;
  return new RegExp(
    `^(?:${locations.join("|")})/(?!${declaration}).*\\.(?:${sourceExtensions.join("|")})$`,
  );
}
