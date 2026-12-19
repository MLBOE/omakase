// Run in a clean source archive. In a checkout, scan tracked source rather
// than local credentials, dependencies, editor state or live test results.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, lstatSync } from "node:fs";
import assert from "node:assert/strict";
const files = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => !d.isDirectory())
    .map((d) => (d.parentPath === "." ? d.name : `${d.parentPath}/${d.name}`));
const source = existsSync(".git")
  ? execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean)
  : [
      ...["docs", "tests", "src", "evals", "prompts"].flatMap(files),
      ...readdirSync(".").filter((x) => lstatSync(x).isFile() && x !== "config.json" && !x.endsWith(".tgz")),
    ];
const compiled = files("dist").sort();
assert.deepEqual(
  compiled,
  source
    .filter((n) => n.startsWith("src/") && n.endsWith(".ts"))
    .map((n) => `dist/${n.slice(4, -3)}.js`)
    .sort(),
);
const unsafe =
  /(?:gh[pousr]_|github_pat_|sk-)[a-zA-Z0-9_-]{18,}|AKIA[A-Z0-9]{16}|-----BEGIN (?:\w+ )?PRIVATE KEY-----|\/home\/(?!eval\b|fixture\b)[\w.-]+\/|\/Users\/[\w.-]+\/|\b192\.168\.\d+\.\d+\b|\borca_session_id:[\da-f-]{36}/;
for (const path of [...source, ...compiled]) {
  assert.ok(!/(^|\/)(config\.json|\.env|\.orca|node_modules|.*\.(pyc?|tgz|jsonl|db))($|\/)/.test(path), path);
  assert.ok(lstatSync(path).isFile(), path);
  assert.ok(!unsafe.test(readFileSync(path, "utf8")), path);
}
console.error("Public hygiene checks passed for %d source and %d built files.", source.length, compiled.length);
