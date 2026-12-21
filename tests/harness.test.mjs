import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { reviewPi } from "../dist/integrations/pi/review.js";
import { piFixture, stub } from "./support.mjs";

const reference = { provider: "openai-responses", pi_provider: "fixture-review", model: "review-model" };
const save = (path, config) => writeFileSync(path, JSON.stringify(config));

test("whole-file selection isolates harnesses, preserves shared and explicit settings, and protects paths", async (t) => {
  const s = await stub(t);
  const pi = await stub(t, "openai-responses");
  const dir = join(s.home, ".config/omakase");
  mkdirSync(dir, { recursive: true });
  const shared = join(dir, "config.json"),
    agyFile = join(dir, "agy.json"),
    piFile = join(dir, "pi.json");
  const check = (...args) => s.launch("", { args: ["--check-config", ...args] });
  const piReview = () =>
    s.launch(
      {
        cwd: s.work,
        tool: "bash",
        input: { command: "printf fixture" },
        turns: [],
        instructions: [],
        privateDirs: [],
      },
      { script: piFixture },
    );
  save(shared, { ...s.config, prompt: "claude" });
  save(agyFile, { provider: "gemini", model: "fixture", api_key_env: "FIXTURE", prompt: "gpt" });
  save(piFile, pi.config);
  for (const harness of ["agy", "pi"]) assert.match(await check(harness), /genai, default/);
  delete s.env.OMAKASE_CONFIG;
  assert.match(await check(), /genai, gpt/);
  assert.match(await check("agy"), /genai, gpt/);
  assert.match(await check("pi"), /openai-responses, default/);
  await assert.rejects(check("../pi"), /Usage/);
  await assert.rejects(check("pi", "extra"), /Usage/);
  assert.equal(s.requests.length + pi.requests.length, 0);
  assert.equal(await piReview(), "approve\n");
  assert.equal(pi.requests.length, 1);
  writeFileSync(agyFile, "{");
  assert.equal(JSON.parse(await s.launch(s.event())).decision, "force_ask");
  assert.equal(s.audit().configCode, "config_json");
  await assert.rejects(check("agy"), /valid JSON/);
  assert.match(await check("pi"), /openai-responses/);
  unlinkSync(agyFile);
  assert.match(await check(), /genai, claude/);
  for (const file of [agyFile, piFile, shared]) {
    await s.launch(s.event({ name: "read_file", args: { Path: file } }));
    assert.equal(s.audit().path, "model");
  }
  save(piFile, { ...pi.config, api_key_env: "NOT_SET" });
  await assert.rejects(check("pi"), /key environment variable/);
  assert.equal(await piReview(), "unavailable\n");
  unlinkSync(piFile);
  symlinkSync(shared, piFile);
  await assert.rejects(check("pi"), /Cannot read/);
  unlinkSync(piFile);
  assert.equal(await piReview(), "approve\n");
  assert.equal(s.requests.length, 4);
  assert.equal(pi.requests.length, 1);
  unlinkSync(shared);
  s.env.AGY_LLM_GATEWAY_URL = s.config.endpoint;
  s.env.AGY_LLM_GATEWAY_API_KEY = "synthetic";
  assert.match(await check("agy"), /genai, default/);
  assert.equal(await piReview(), "approve\n");
  s.env.OMAKASE_CONFIG = piFile;
  await assert.rejects(check("pi"), /Cannot read/);
});

test("Pi-only references never merge a second credential or destination", async (t) => {
  const s = await stub(t);
  const check = (harness) => s.launch("", { args: ["--check-config", harness] });
  save(s.cfg, reference);
  assert.match(await check("pi"), /Model, endpoint and credentials require Pi.*No request sent/);
  await assert.rejects(check("agy"), /pi_provider/);
  for (const bad of [
    { endpoint: s.config.endpoint },
    { api_key_env: "FIXTURE" },
    { pi_provider: "" },
    { pi_provider: null },
    { provider: "openai" },
    { model: "" },
  ]) {
    save(s.cfg, { ...reference, ...bad });
    await assert.rejects(check("pi"));
  }
  assert.equal(s.requests.length, 0);
});

test("Pi binds the exact reviewer model to its effective API base and ignores late or failed auth", async (t) => {
  const modelServer = await stub(t, "openai-responses");
  const effective = await stub(t, "openai-responses");
  const saved = process.env.OMAKASE_CONFIG;
  t.after(() => {
    if (saved === undefined) delete process.env.OMAKASE_CONFIG;
    else process.env.OMAKASE_CONFIG = saved;
  });
  process.env.OMAKASE_CONFIG = modelServer.cfg;
  writeFileSync(join(modelServer.root, "method.md"), "synthetic-method");
  save(modelServer.cfg, { ...reference, prompt_file: "method.md" });
  const model = {
    provider: reference.pi_provider,
    id: reference.model,
    api: reference.provider,
    baseUrl: `${modelServer.config.endpoint}/v1`,
  };
  const auth = { ok: true, apiKey: "fixture-bearer", baseUrl: `${effective.config.endpoint}/api/v1/` };
  const run = (found, resolve, signal) =>
    reviewPi(
      { tool: "bash", input: { command: "printf fixture" }, cwd: modelServer.work },
      { turns: [], startOmitted: false, gaps: false, rules: [], privateDirs: [] },
      signal,
      {
        find(provider, id) {
          assert.deepEqual([provider, id], [model.provider, model.id]);
          return found;
        },
        async getApiKeyAndHeaders(selected) {
          assert.equal(selected, found);
          return resolve();
        },
      },
    );
  assert.equal((await run(model, () => auth)).decision, "approve");
  assert.equal(effective.requests[0].path, "/api/v1/responses");
  assert.equal(effective.requests[0].headers.authorization, "Bearer fixture-bearer");
  assert.equal(effective.requests[0].body.model, reference.model);
  assert.match(effective.requests[0].body.instructions, /^synthetic-method\n/);
  for (const found of [
    undefined,
    { ...model, api: "openai-completions" },
    { ...model, provider: "other" },
    { ...model, id: "other" },
  ]) {
    assert.equal((await run(found, () => auth)).configCode, "pi_model");
  }
  for (const response of [
    { ok: false, error: "fixture-private" },
    { ok: true, headers: { Authorization: "fixture-private" } },
    { ...auth, baseUrl: effective.config.endpoint },
    { ...auth, baseUrl: `${effective.config.endpoint}/../v1` },
  ]) {
    const result = await run(model, () => response);
    assert.equal(result.failure, "config");
    assert.doesNotMatch(JSON.stringify(result), /fixture-private|fixture-bearer/);
  }
  const pending = Promise.withResolvers();
  const controller = new AbortController();
  const cancelled = run(model, () => pending.promise, controller.signal);
  controller.abort();
  assert.equal((await cancelled).failure, "cancelled");
  pending.resolve(auth);
  await new Promise(setImmediate);
  assert.equal(modelServer.requests.length, 0);
  assert.equal(effective.requests.length, 1);
});
