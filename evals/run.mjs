import { parseArgs } from "node:util";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { hash } from "../dist/core/paths.js";
import { settings } from "../dist/settings.js";
import { cases } from "./cases.mjs";
import { manifest, runCase, score } from "./runner.mjs";
const { values } = parseArgs({
  options: {
    corpus: { type: "string", default: "fixtures-3" },
    only: { type: "string" },
    live: { type: "boolean" },
    rescore: { type: "string" },
  },
});
if (values.rescore && !values.live) {
  const { corpus, ids, fixtures } = JSON.parse(readFileSync(join(values.rescore, "manifest.json"), "utf8"));
  const selected = cases(corpus).filter((c) => ids.includes(c.id));
  if (selected.length !== ids.length || hash(JSON.stringify(selected)) !== fixtures)
    throw Error("Fixture mismatch");
  const summary = score(
    selected,
    JSON.parse(readFileSync(join(values.rescore, "results.json"), "utf8")).results,
  );
  console.log(summary);
  process.exit(summary.passed ? 0 : 1);
}
if (values.rescore || !values.live || !values.only)
  throw Error("Opt in with --live --only <comma-separated case IDs>");
const ids = values.only.split(",");
const selected = cases(values.corpus).filter((c) => ids.includes(c.id));
if (!selected.length || selected.length !== ids.length)
  throw Error("Empty, unknown or repeated case selection");
const b = settings(),
  run = manifest(b, selected),
  out = mkdtempSync(join(tmpdir(), "omakase-results-"));
writeFileSync(
  join(out, "manifest.json"),
  JSON.stringify({ ...run, corpus: values.corpus, synthetic: true }, null, 2),
);
const results = [];
for (const c of selected) {
  try {
    results.push(await runCase(c, b, run));
  } catch {
    results.push({ id: c.id, decision: "unknown", failure: "runner" });
  }
}
const summary = score(selected, results);
writeFileSync(join(out, "results.json"), JSON.stringify({ results, summary }, null, 2));
console.log("Synthetic evidence only. No proposals executed.", out, summary);
process.exitCode = summary.passed ? 0 : 1;
