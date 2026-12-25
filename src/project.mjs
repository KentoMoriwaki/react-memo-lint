import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import Ajv from "ajv";
import schema from "../react-memo.schema.json" with { type: "json" };

export const configName = "react-memo.config.json";
const validate = new Ajv({ ownProperties: true }).compile(schema);
export const sourceExtensions = ["ts", "tsx", "mts", "cts"];
export const declarationExtensions = ["ts", "mts", "cts"];
const cache = new Map();

function read(path) {
  const { mtimeMs } = statSync(path);
  const cached = cache.get(path);
  if (cached?.mtimeMs === mtimeMs) return cached.project;
  const root = dirname(path);
  const config = JSON.parse(readFileSync(path, "utf8"));
  if (!validate(config)) {
    const { dataPath, message, params } = validate.errors[0];
    const detail =
      params.additionalProperty !== undefined
        ? `unknown property "${params.additionalProperty}"`
        : params.allowedValues
          ? `expected one of ${params.allowedValues.join(", ")}`
          : message;
    throw new Error(`${path}: ${dataPath || "config"} ${detail}`);
  }
  const project = {
    root,
    directories: config.directories,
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
export function findProject(from) {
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
export function sourcePattern({ directories }, root) {
  const locations = directories.map((dir) =>
    resolve(root, dir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  );
  const declaration = `.*\\.d\\.(?:${declarationExtensions.join("|")})$`;
  return new RegExp(
    `^(?:${locations.join("|")})/(?!${declaration}).*\\.(?:${sourceExtensions.join("|")})$`,
  );
}
