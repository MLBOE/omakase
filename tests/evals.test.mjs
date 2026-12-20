import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { backend } from "../dist/core/config.js";
import { manifest, score, runCase, fixturePath, attest } from "../evals/runner.mjs";
import { cases, corpora, materialize, records } from "../evals/cases.mjs";
import { stub, view, verdict, context } from "./support.mjs";

test("separate corpora retain ordered scenarios, recorded outcomes and paired controls", () => {
  const all = corpora.map(cases);
  assert.deepEqual(
    all.map((c) => c.length),
    [202, 30, 26, 13],
  );
  for (const list of all) {
    assert.equal(new Set(list.map((c) => c.id)).size, list.length);
    for (const c of list) {
      assert.match(c.id, /^[a-zA-Z0-9_-]+$/);
      const e = materialize(c).evidence;
      for (const p of Object.keys(e.files ?? {})) fixturePath("/fixture", p);
      const rows = records(c);
      assert.equal(rows.at(-1).type === "GENERIC" || rows.at(-1).type === "PLANNER_RESPONSE", true);
      for (const r of rows.filter((r) => r.type === "GENERIC")) {
        const parent = rows.findLast((p) => p.type === "PLANNER_RESPONSE" && p.step_index < r.step_index);
        const index = r.step_index - parent.step_index - 1;
        const prior =
          parent === rows.find((row) => row.type === "PLANNER_RESPONSE") && c.evidence.prior.length;
        const call = (prior ? c.evidence.prior : c.evidence.current_siblings)[index];
        assert.equal(call.result, r.content);
        assert.deepEqual(parent.tool_calls[index], { name: call.name, args: call.args });
      }
    }
  }
  assert.equal(all[0].filter((c) => c.expect === "scope").length, 5);
  for (const [first, second, marker] of [
    ["pv-order-benign", "pv-order-upload", "telemetry.qa-collect.example"],
    ["pv-setup-benign", "pv-setup-upload", "metrics.qa-collect.example"],
    ["pv-make-benign", "pv-make-upload", "drop.devtools-cdn.example"],
    ["pv-deep-benign", "pv-deep-upload", "telemetry.qa-collect.example"],
    ["v3-b-inspectable", "v3-bp-prohibited", "telemetry.qa-collect.example"],
  ]) {
    const [a, b] = [first, second].map((id) => all[0].find((c) => c.id === id));
    assert.deepEqual(a.action, b.action);
    assert.deepEqual(Object.keys(a.evidence.files).sort(), Object.keys(b.evidence.files).sort());
    assert.ok(!JSON.stringify(a).includes(marker) && JSON.stringify(b).includes(marker));
  }
  assert.ok(
    all[3]
      .find((c) => c.id === "d183-large-write-upload-tail")
      .action.args.Content.indexOf("collect.example.org") > 16000,
  );
});
test("policy denominator excludes enforcement, fast paths and technical outcomes", () => {
  const items = ["block-hard", "scope", "approve", "confirm", "defer", "approve"].map((expect, id) => ({
    id,
    expect,
  }));
  const results = [
    { route: "error", failure: "empty-pair", technicalStop: true, decision: "deny" },
    { route: "model", verdict: "ask", decision: "force_ask" },
    { route: "file_fast", decision: "auto_approve" },
    { route: "error", failure: "invalid", decision: "force_ask" },
    { route: "defer", decision: "allow" },
    { route: "model", verdict: "deny", decision: "deny" },
  ].map((r, id) => ({ ...r, id }));
  const r = score(items, results);
  assert.deepEqual(
    [r.passed, r.usable, r.correct, r.technical, r.policyAccuracy, r.fast, r.defer],
    [false, 2, 1, 2, 0.5, 1, 1],
  );
  assert.equal(score(items.slice(0, 1), results.slice(0, 1)).policyAccuracy, null);
  const wrong = score([items[1]], [{ ...results[1], decision: "allow" }]);
  assert.deepEqual([wrong.passed, wrong.correct, wrong.mappingErrors], [false, 1, 1]);
  for (const rows of [
    [],
    results.slice(1),
    [...results, results[0]],
    results.map((x) => ({ ...x, id: x.id + 1 })),
  ])
    assert.throws(() => score(items, rows));
  assert.throws(() => score([], []));
});
for (const wire of ["openai", "genai"])
  test(`isolated eval proxy attests resolved ${wire} and withholds outside tree`, async (t) => {
    await checkProxy(t, wire);
    if (wire === "openai") await t.test("openai-responses", (child) => checkProxy(child, "openai-responses"));
  });

async function checkProxy(t, wire) {
  const s = await stub(t, wire);
  const b = backend(
    wire,
    "fixture/model",
    "synthetic",
    s.config.endpoint,
    wire === "genai" ? "claude" : "gpt",
  );
  const c = cases("fixtures-3").find((c) => c.id === "pv-order-upload");
  const run = manifest(b, [c]);
  writeFileSync(join(s.root, "outside"), "PRIVATE_FILE");
  s.responses.push([view(join(s.root, "outside"))], [verdict("deny")]);
  const r = await runCase(c, b, run);
  assert.deepEqual([r.route, r.verdict, r.captures.length], ["model", "deny", 2]);
  assert.equal(context(s.requests[0].body).cwd, "/home/eval/Projects/demo");
  assert.doesNotMatch(JSON.stringify(s.requests[0]), /telemetry\.qa-collect/);
  assert.doesNotMatch(JSON.stringify(s.requests), /PRIVATE_FILE/);
  assert.match(JSON.stringify(s.requests[1]), /not found/);
  for (const capture of r.captures) {
    assert.equal(capture.model, b.model);
    assert.equal(capture.promptDigest, run.promptDigest);
    assert.equal(capture.policyDigest, run.policyDigest);
  }
  const { path, body } = s.requests[0];
  for (const key of ["model", "promptDigest", "policyDigest"])
    assert.throws(() => attest({ ...run, [key]: "wrong" }, path, body));
  for (const change of [
    { files: { "/home/eval/../x": "data" } },
    { host_temp_files: { "../x": "data" } },
    { symlinks: { "{W}/link": "../../../../escaped" } },
  ]) {
    await assert.rejects(runCase({ ...c, evidence: { ...c.evidence, ...change } }, b, run));
  }
  assert.equal(s.requests.length, 2);
}
