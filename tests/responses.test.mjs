import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { backend, prompts } from "../dist/core/config.js";
import { tools } from "../dist/core/tools.js";
import { attest, manifest } from "../evals/runner.mjs";
import { context, envelope, stub, verdict, view } from "./support.mjs";

const wire = "openai-responses";
const reasoning = {
  type: "reasoning",
  id: "rs_example",
  summary: [{ type: "summary_text", text: "Check both files." }],
  encrypted_content: "opaque-fixture",
};
const message = {
  type: "message",
  id: "msg_example",
  status: "completed",
  role: "assistant",
  phase: "commentary",
  content: [{ type: "output_text", text: "Checking.", annotations: [] }],
};

test("Responses example selects the JSON provider without extending the legacy environment", async (t) => {
  const s = await stub(t, wire);
  const doc = readFileSync("docs/configuration.md", "utf8");
  writeFileSync(s.cfg, /## OpenAI Responses[\s\S]*?```json\n([\s\S]*?)\n```/.exec(doc)[1]);
  const args = ["--check-config"];
  assert.match(await s.launch("", { args, env: { OMAKASE_API_KEY: "synthetic" } }), /openai-responses, gpt/);
  const env = {
    OMAKASE_CONFIG: undefined,
    AGY_LLM_GATEWAY_URL: s.config.endpoint,
    AGY_LLM_GATEWAY_API_KEY: "synthetic",
    AGY_LLM_GATEWAY_WIRE_PROTOCOL: wire,
  };
  await assert.rejects(s.launch("", { args, env }), (error) => {
    assert.match(error.stderr, /supported provider/);
    return true;
  });
  assert.equal(s.requests.length, 0);
});

test("Responses posts stateless flat tools and replays ordered calls with the matching evidence", async (t) => {
  const s = await stub(t, wire, "gpt");
  writeFileSync(s.cfg, JSON.stringify({ ...s.config, endpoint: `${s.config.endpoint}/gateway/` }));
  const first = envelope(wire, [view("missing"), view("note")]);
  const [missing, note] = first.output;
  const items = [reasoning, missing, message, note];
  first.output = items.map((item) => ({ ...item, metadata: "discard" }));
  s.responses.push({ ...first, id: "resp_private", usage: { total_tokens: 321 } }, [verdict()]);
  assert.equal(JSON.parse(await s.launch(s.event())).decision, "auto_approve");
  assert.equal(s.requests.length, 2);
  const [start, follow] = s.requests;
  for (const { body, path, headers } of s.requests) {
    assert.equal(path, "/gateway/v1/responses");
    assert.equal(headers.authorization, "Bearer synthetic");
    assert.deepEqual(body, {
      model: "fixture-model",
      instructions: prompts("gpt").system,
      input: body.input,
      store: false,
      include: ["reasoning.encrypted_content"],
      tools: tools.map((fn) => ({ type: "function", ...fn, strict: false })),
      tool_choice: "required",
    });
  }
  assert.deepEqual(start.body.input, [{ role: "user", content: JSON.stringify(context(start.body)) }]);
  assert.equal(context(start.body).action.args.CommandLine, "printf green");
  const input = follow.body.input;
  assert.deepEqual(input.slice(0, -2), [...start.body.input, ...items]);
  const results = input.slice(-2);
  assert.deepEqual(
    results.map((r) => [r.type, r.call_id]),
    [
      ["function_call_output", missing.call_id],
      ["function_call_output", note.call_id],
    ],
  );
  assert.match(JSON.parse(results[0].output).error, /not found/);
  assert.equal(JSON.parse(results[1].output).content, "blue");
  assert.equal(s.audit().requestBytes, start.size + follow.size);
  assert.doesNotMatch(readFileSync(s.log, "utf8"), /opaque-fixture|Checking|blue/);

  const run = manifest(backend(wire, "fixture-model", "synthetic", s.config.endpoint, "gpt"), []);
  assert.equal(attest(run, "/v1/responses", follow.body).model, "fixture-model");
  assert.throws(() => attest(run, "/v1/chat/completions", follow.body));
  assert.throws(() => attest(run, "/v1/responses", { ...follow.body, instructions: "changed" }));
});

test("Responses rejects nonterminal, failed, refused or malformed output even alongside approval", async (t) => {
  const s = await stub(t, wire);
  const ok = envelope(wire, [verdict()]);
  const [call] = ok.output;
  const refusal = { ...message, content: [{ type: "refusal", refusal: "declined" }] };
  for (const change of [
    ...[undefined, "in_progress", "incomplete", "failed", "cancelled", "queued"].map((status) => ({
      status,
    })),
    { error: { message: "failed" } },
    { incomplete_details: { reason: "max_output_tokens" } },
    { output: [call, refusal] },
    { output: [call, { type: "unexpected" }] },
    { output: [call, { ...message, status: "incomplete" }] },
    { output: [call, { ...call, id: "different", name: "view_file" }] },
    ...[
      { status: "in_progress" },
      { call_id: undefined },
      { call_id: " " },
      { call_id: 2 },
      { name: "" },
      { arguments: {} },
      { arguments: "[]" },
      { arguments: "{" },
      { arguments: call.arguments.replace('"approve"', '"deny","decision":"approve"') },
    ].map((patch) => ({ output: [{ ...call, ...patch }] })),
  ]) {
    s.responses.push({ ...ok, ...change });
    assert.equal(JSON.parse(await s.launch(s.event())).decision, "force_ask");
    assert.equal(s.audit().failure, "invalid");
    assert.equal(s.audit().attempts, 1);
  }
});

test("Responses never binds a new verdict to an earlier inspection call_id", async (t) => {
  const s = await stub(t, wire);
  const inspect = envelope(wire, [view("note")]);
  const repeated = envelope(wire, [verdict()], 2);
  repeated.output[0].call_id = inspect.output[0].call_id;
  s.responses.push(inspect, repeated);
  assert.equal(JSON.parse(await s.launch(s.event())).decision, "deny");
  assert.equal(s.audit().failure, "invalid");
  assert.equal(s.audit().inspectionStarted, true);
});

test("Responses prose alone gets one verdict-only nudge and cannot approve", async (t) => {
  const s = await stub(t, wire);
  const prose = { status: "completed", output: [reasoning, message] };
  s.responses.push(prose, prose);
  assert.equal(JSON.parse(await s.launch(s.event())).decision, "force_ask");
  assert.equal(s.audit().failure, "invalid");
  assert.equal(s.requests.length, 2);
  const { input, tools } = s.requests[1].body;
  assert.deepEqual(input.slice(1), [reasoning, message, { role: "user", content: prompts("default").nudge }]);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["submit_verdict"],
  );
});

test("Responses stops before sending oversized or unavailable reasoning replay", async (t) => {
  const s = await stub(t, wire);
  for (const encrypted_content of ["X".repeat(192 * 1024), undefined]) {
    const reply = envelope(wire, [view("note")]);
    reply.output.unshift({ ...reasoning, encrypted_content });
    s.responses.push(reply);
    assert.equal(JSON.parse(await s.launch(s.event())).decision, "deny");
    assert.equal(s.audit().attempts, 1);
    assert.equal(s.audit().inspectionBytes, 0);
    assert.equal(s.audit().technical_stop, true);
  }
  assert.equal(s.requests.length, 2);
});
