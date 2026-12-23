// Put the pinned Compiler into the package, so that the lint rules, the audit
// and the Vite plugin can never be used with another one.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const target = join(root, "compiler");
const stamp = join(target, ".integrity");
const { url, integrity } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).compiler;

if (!existsSync(stamp) || readFileSync(stamp, "utf8") !== integrity) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  const tarball = Buffer.from(await response.arrayBuffer());
  const actual = `sha512-${createHash("sha512").update(tarball).digest("base64")}`;
  if (actual !== integrity) throw new Error(`${url}: expected ${integrity}, got ${actual}`);
  rmSync(target, { recursive: true, force: true });
  const unpacked = join(root, ".compiler");
  rmSync(unpacked, { recursive: true, force: true });
  mkdirSync(unpacked);
  // npm tarballs hold everything in package/.
  execFileSync("tar", ["-xzf", "-", "-C", unpacked, "--strip-components=1"], { input: tarball });
  writeFileSync(join(unpacked, ".integrity"), integrity);
  renameSync(unpacked, target);
  console.log(`compiler/: ${url}`);
}
