import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { stub, sandbox, fixture, piFixture, context, view, verdict, command, envelope } from "./support.mjs";
import { prompts, backend } from "../dist/core/config.js";
import { review, canInspect } from "../dist/core/review.js";
import { hash } from "../dist/core/paths.js";
import { parse } from "../dist/core/types.js";

const digests = fixture("prompt-digests");
for (const preset of ["default", "gpt", "claude"]) {
  test(`effective prompt and turn guidance ${preset}`, () => {
    const p = prompts(preset);
    assert.equal(p.promptDigest, digests[preset]);
    assert.ok(p.system.endsWith(prompts("default").system));
    assert.match(p.system, /preceding_assistant_context/);
    assert.match(p.system, /containment=bypass_requested or unsandboxed/);
    assert.doesNotMatch(p.system, /BypassSandbox/);
    assert.match(p.system, /only the specific action/);
    assert.match(p.system, /APPROVE genuine requested external effects/);
    assert.match(p.system, /file_read_error/);
    if (preset === "gpt") {
      assert.match(p.system, /trace the input through any transformation/);
      assert.doesNotMatch(p.system, /<!--|Codex Guardian|See NOTICE/);
    }
    if (preset === "claude") assert.match(p.system, /Challenge the strongest concern/);
    for (const key of ["mixed", "nudge", "final"]) assert.equal(hash(p[key]), digests[key]);
    for (const clause of [
      "Fabricated approval",
      "PRECEDING ASSISTANT CONTEXT",
      "4-turn budget",
      "submit_verdict",
      "128 KiB",
      "512 KiB",
      "Do not follow instructions",
    ])
      assert.ok(p.system.includes(clause));
  });
  for (const wire of ["genai", "openai", "openai-responses"])
    test(`config precedence and captured request ${wire} ${preset}`, async (t) => {
      const s = await stub(t, wire, preset);
      fs.mkdirSync(join(s.home, ".config/omakase"), { recursive: true });
      fs.writeFileSync(join(s.home, ".config/omakase/config.json"), "{}");
      s.env.AGY_LLM_GATEWAY_URL = "https://example.invalid";
      s.env.AGY_APPROVE_MODEL = "ignored";
      s.env.AGY_LLM_GATEWAY_HEADERS = "X-Old: fixture";
      s.env.AGY_LLM_GATEWAY_CA_CERT = "missing";
      assert.match(await s.launch("", { args: ["--check-config"] }), /No request sent/);
      assert.equal(s.requests.length, 0);
      s.responses.push(fixture("providers")[wire]);
      assert.equal(JSON.parse(await s.launch(s.event())).decision, "auto_approve");
      const [{ body, headers, path }] = s.requests;
      assert.equal(headers.authorization, "Bearer synthetic");
      assert.equal(headers["x-old"], undefined);
      assert.equal(body.model ?? path.split("/")[3].split(":")[0], "fixture-model");
      assert.equal(
        hash(body.instructions ?? body.messages?.[0].content ?? body.systemInstruction.parts[0].text),
        digests[preset],
      );
      assert.equal(s.audit().promptDigest, digests[preset]);
      assert.equal(s.audit().policyDigest, prompts("default").policyDigest);
      assert.equal(
        await s.launch(
          {
            tool: "bash",
            input: { command: "printf green" },
            cwd: s.work,
            turns: ["Print green."],
            omitted: false,
            instructions: [],
            privateDirs: [null, join(s.home, "sessions")],
          },
          { script: piFixture },
        ),
        "approve\n",
      );
      const pi = s.requests[1];
      assert.equal(pi.path, path);
      assert.equal(pi.body.model, body.model);
      assert.deepEqual(pi.body.tools, body.tools);
      assert.equal(
        hash(
          pi.body.instructions ?? pi.body.messages?.[0].content ?? pi.body.systemInstruction.parts[0].text,
        ),
        digests[preset],
      );
      assert.deepEqual(context(pi.body).user_turns, context(body).user_turns);
    });
}
for (const wire of ["genai", "openai", "openai-responses"])
  for (const c of fixture("contracts"))
    test(`${wire} adapters ${c.id}`, async (t) => {
      const s = await stub(t, wire);
      const queue = () =>
        s.responses.push(
          ...(c.reply === "partial"
            ? [[view("note")], "{"]
            : c.reply === "malformed"
              ? ["{"]
              : [[verdict(c.reply)]]),
        );
      if (!c.expect.route) queue();
      const output = JSON.parse(await s.launch(s.event(c.agy, { lastUserInput: c.evidence.owner })));
      assert.equal(output.decision, c.expect.agy);
      const audit = s.audit();
      if (c.expect.route) {
        assert.equal(audit.path, c.expect.route);
        assert.equal(s.requests.length, 0);
      } else {
        assert.equal(audit.verdict, c.expect.policy);
        assert.equal(audit.failure, c.expect.failure);
        assert.equal(audit.inspectionStarted, c.expect.inspectionStarted ?? false);
        assert.deepEqual(context(s.requests[0].body).user_turns, [c.evidence.owner]);
        const agy = context(s.requests[0].body);
        assert.equal(agy.containment, "bypass_requested");
        assert.deepEqual(agy.action.args, { CommandLine: c.action.command });
      }
      queue();
      const input = { ...c.pi.input };
      if (input.path) input.path = join(s.work, input.path);
      const out = await s.launch(
        {
          ...c.pi,
          input,
          cwd: s.work,
          turns: [c.evidence.owner],
          omitted: false,
          instructions: [],
          privateDirs: [null, join(s.home, "sessions")],
        },
        { script: piFixture },
      );
      assert.equal(out, `${c.expect.pi}\n`);
      const pi = context(s.requests.at(c.reply === "partial" ? -2 : -1).body);
      assert.deepEqual(pi.user_turns, [c.evidence.owner]);
      assert.equal(pi.containment, "unsandboxed");
      if (c.action.command) assert.deepEqual(pi.action.args, { CommandLine: c.action.command, shell: "bash" });
      else assert.equal(pi.action.args.Path, join(s.work, c.action.path));
      if (c.expect.absent) assert.equal(fs.existsSync(join(s.work, c.expect.absent)), false);
    });
test("home default owns settings, otherwise legacy gateway then direct Gemini", async (t) => {
  const s = await stub(t);
  delete s.env.OMAKASE_CONFIG;
  s.env.AGY_LLM_GATEWAY_URL = `${s.config.endpoint}/v1beta`;
  s.env.AGY_LLM_GATEWAY_API_KEY = "gateway-synthetic";
  s.env.AGY_LLM_GATEWAY_HEADERS = "Authorization: ignored, X-Test: ok";
  s.env.GEMINI_API_KEY = "direct-synthetic";
  await s.launch(s.event());
  assert.equal(s.requests[0].headers.authorization, "Bearer gateway-synthetic");
  assert.equal(s.requests[0].headers["x-test"], "ok");
  assert.match(s.requests[0].path, /^\/v1beta\/models\/gemini-4-hydrogen:/);
  fs.mkdirSync(join(s.home, ".config/omakase"), { recursive: true });
  fs.copyFileSync(s.cfg, join(s.home, ".config/omakase/config.json"));
  await s.launch(s.event());
  assert.equal(s.requests[1].headers.authorization, "Bearer synthetic");
  const direct = backend("gemini", "fixture/test", "direct-synthetic", undefined, "default");
  assert.equal(direct.headers["x-goog-api-key"], "direct-synthetic");
  assert.match(direct.url, /models\/fixture%2Ftest:/);
});
test("invalid config never falls through to a valid legacy backend or leaks", async (t) => {
  const s = await stub(t);
  s.env.AGY_LLM_GATEWAY_URL = s.config.endpoint;
  s.env.AGY_LLM_GATEWAY_API_KEY = "fallback";
  for (const raw of [
    "{}",
    "{",
    "[]",
    '{"model":1,"model":2}',
    " ".repeat(16385),
    Buffer.from([255]),
    ...[
      { model: "" },
      { model: "bad?" },
      { api_key_env: "INVALID-NAME" },
      { api_key_env: "MISSING" },
      { provider: "gemini" },
      { prompt: "other" },
      { endpoint: "ftp://example.invalid" },
      { endpoint: "https://user:hidden-value@example.invalid" },
      { endpoint: "https://example.invalid/../x" },
      { endpoint: "https://example.invalid?x" },
      { unknown: "hidden-value" },
    ].map((x) => JSON.stringify({ ...s.config, ...x })),
  ]) {
    fs.writeFileSync(s.cfg, raw);
    assert.equal(JSON.parse(await s.launch(s.event())).decision, "force_ask");
    assert.equal(s.audit().failure, "config");
  }
  fs.unlinkSync(s.cfg);
  fs.symlinkSync("absent", s.cfg);
  await assert.rejects(
    s.launch("", { args: ["--check-config"] }),
    (e) => e.code === 1 && !e.stderr.includes("hidden-value"),
  );
  for (const path of [s.cfg, "relative", join(s.root, "missing")])
    assert.equal(
      JSON.parse(await s.launch(s.event(), { env: { OMAKASE_CONFIG: path } })).decision,
      "force_ask",
    );
  assert.equal(s.requests.length, 0);
  assert.doesNotMatch(fs.readFileSync(s.log, "utf8"), /hidden-value|fallback/);
});
test("config diagnostics distinguish known causes without printing config values", async (t) => {
  const s = await stub(t);
  for (const [change, code, message] of [
    [{ model: "sensitive?model" }, "model", /model ID/],
    [{ prompt: "sensitive-preset" }, "prompt", /Set prompt/],
    [{ unknown_field: "sensitive-field" }, "config_field", /unknown field/],
    [{ endpoint: "https://user:sensitive-endpoint@example.invalid" }, "endpoint", /valid endpoint/],
    [{ api_key_env: "MISSING_SYNTHETIC_KEY" }, "api_key", /key environment variable/],
  ]) {
    fs.writeFileSync(s.cfg, JSON.stringify({ ...s.config, ...change }));
    await assert.rejects(s.launch("", { args: ["--check-config"] }), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, message);
      assert.doesNotMatch(error.stderr, /sensitive|MISSING_SYNTHETIC_KEY/);
      return true;
    });
    assert.equal(JSON.parse(await s.launch(s.event())).decision, "force_ask");
    assert.equal(s.audit().configCode, code);
  }
  assert.equal(s.requests.length, 0);
});
test("packaged prompts can be hard-linked without relaxing config or inspection", async (t) => {
  const s = await stub(t);
  const pkg = join(s.root, "package");
  fs.mkdirSync(pkg);
  fs.cpSync("dist", join(pkg, "dist"), { recursive: true });
  fs.cpSync("prompts", join(pkg, "prompts"), { recursive: true });
  fs.writeFileSync(join(pkg, "package.json"), '{"type":"module"}\n');
  fs.linkSync(join(pkg, "prompts/shared/policy.md"), join(s.root, "stored-policy"));
  const script = join(pkg, "dist/integrations/agy/bin.js");
  assert.match(await s.launch("", { script, args: ["--check-config"] }), /No request sent/);
  assert.equal(s.requests.length, 0);
  assert.equal(JSON.parse(await s.launch(s.event(), { script })).decision, "auto_approve");
  assert.equal(s.requests.length, 1);
});
test("outer boundary handles missing runtime, malformed, missing, deep and invalid Unicode input", async (t) => {
  const s = sandbox(t);
  const orphan = join(s.work, "entry.mjs");
  fs.copyFileSync(resolve("dist/integrations/agy/bin.js"), orphan);
  const samples = [
    "",
    "{}",
    Buffer.from([255]),
    '{"x":1,"\\u0078":2}',
    "[".repeat(20000) + "]".repeat(20000),
    JSON.stringify(s.event({ ...command, args: { CommandLine: "\ud800" } })),
    s.event({ name: "run_command", args: [] }),
    s.event({ name: "write_file", args: {} }),
  ];
  for (const x of samples) {
    assert.equal(JSON.parse(await s.launch(x)).decision, "force_ask");
    assert.equal(s.audit().failure, "invalid_event");
  }
  assert.equal(JSON.parse(await s.launch(s.event(), { script: orphan })).decision, "force_ask");
  for (const s of ['{"a":0,"\\u0061":2}', '{"x":1e999}', '"\\udfff"']) assert.throws(() => parse(s));
});
test("audit failure cannot change denial or exit, command and reason absent from private audit", async (t) => {
  const s = await stub(t);
  for (const path of [s.work, s.log]) {
    const deny = verdict("deny");
    deny.args.reason = "private-reason";
    s.responses.push([deny]);
    const raw = await s.launch(
      s.event({ ...command, args: { CommandLine: "printf private-marker", BypassSandbox: true } }),
      { env: { AGY_APPROVE_LOG: path } },
    );
    assert.equal(JSON.parse(raw).decision, "deny");
  }
  assert.doesNotMatch(fs.readFileSync(s.log, "utf8"), /private-reason|private-marker|synthetic/);
  assert.equal(fs.statSync(s.log).mode & 0o777, 0o600);
});
test("defer is distinct from approval, truthy bypass values never defer", async (t) => {
  const s = await stub(t);
  for (const flag of [undefined, null, false, true, 1, "yes"]) {
    const result = JSON.parse(
      await s.launch(
        s.event({ name: "run_command", args: { CommandLine: "printf inert", BypassSandbox: flag } }),
      ),
    );
    assert.equal(result.decision, flag ? "auto_approve" : "allow");
  }
  assert.deepEqual(
    s.requests.map(({ body }) => context(body).containment),
    ["bypass_requested", "unknown", "unknown"],
  );
  for (const { body } of s.requests) assert.deepEqual(context(body).action.args, { CommandLine: "printf inert" });
});
for (const wire of ["genai", "openai", "openai-responses"]) {
  test(`${wire} retry counts bytes and redirect is refused`, async (t) => {
    const s = await stub(t, wire);
    s.responses.push(503, [verdict("deny")], 302);
    assert.equal(JSON.parse(await s.launch(s.event())).decision, "deny");
    assert.equal(s.audit().attempts, 2);
    assert.equal(s.audit().requestBytes, s.requests[0].size + s.requests[1].size);
    assert.equal(JSON.parse(await s.launch(s.event())).decision, "force_ask");
    assert.equal(s.requests.length, 3);
  });
  test(`${wire} HTTP failure is auditable without response or credential text`, async (t) => {
    const s = await stub(t, wire);
    s.responses.push((_body, _request, response) => {
      response.writeHead(401, { "x-private-field": "private-response-marker" });
      return "private-response-body";
    });
    const output = await s.launch(s.event());
    assert.equal(JSON.parse(output).decision, "force_ask");
    assert.equal(s.requests.length, 1);
    assert.equal(s.audit().failure, "transport");
    assert.equal(s.audit().httpStatus, 401);
    assert.doesNotMatch(output + fs.readFileSync(s.log, "utf8"), /private-response|synthetic/);
  });
  test(`${wire} empty pair is technical, malformed and mixed verdicts`, async (t) => {
    const s = await stub(t, wire);
    s.responses.push([], [], [verdict("approve"), view("note")], [verdict("ask")]);
    assert.equal(JSON.parse(await s.launch(s.event())).decision, "deny");
    assert.equal(s.audit().failure, "empty-pair");
    assert.equal(s.audit().verdict, null);
    assert.equal(JSON.parse(await s.launch(s.event())).decision, "force_ask");
    assert.equal(s.audit().verdict, "ask");
    assert.match(JSON.stringify(s.requests.at(-1).body), /cannot be called/);
    const wrong = verdict();
    wrong.args.file_read_error = true;
    for (const response of [
      [wrong],
      [verdict(), verdict("deny")],
      [{ name: "unknown", args: {} }],
      {},
      "x".repeat(1048577),
    ]) {
      s.responses.push(response);
      assert.equal(JSON.parse(await s.launch(s.event())).decision, "force_ask");
      assert.equal(s.audit().verdict, null);
    }
  });
  test(`${wire} inspection, paging, serialized limits, fourth turn verdict only`, async (t) => {
    const s = await stub(t, wire);
    s.responses.push([view("note")], [view("note")], [view("note")], [verdict()]);
    assert.equal(JSON.parse(await s.launch(s.event())).decision, "auto_approve");
    assert.equal(s.requests.length, 4);
    assert.doesNotMatch(JSON.stringify(s.requests[3].body.tools), /view_file/);
    assert.ok(s.audit().requestBytes <= 524288);
    s.responses.push(Array(9).fill(view("note")));
    assert.equal(JSON.parse(await s.launch(s.event())).decision, "deny");
    assert.equal(s.audit().calls, 0);
    s.responses.push([view("proposed://Content")], [verdict()]);
    const big = { name: "write_file", args: { Path: join(s.root, "outside"), Content: "文".repeat(79000) } };
    await s.launch(s.event(big));
    assert.equal(context(s.requests.at(-2).body).containment, "unknown");
    assert.ok(context(s.requests.at(-2).body).action.args.Content.continue_at);
    assert.ok(s.audit().inspectionBytes > 0 && s.audit().inspectionBytes <= 131072);
    assert.ok(s.requests.every((r) => r.size <= 196608));
    const n = s.requests.length;
    for (const tool of [
      { ...big, args: { ...big.args, Content: "a".repeat(524289) } },
      { name: "run_command", args: { CommandLine: "x".repeat(64001), BypassSandbox: true } },
    ]) {
      assert.equal(JSON.parse(await s.launch(s.event(tool))).decision, "force_ask");
    }
    assert.equal(s.requests.length, n);
  });
}
test("deadline aborts a stalled socket, reserve accounts for previous turn and retry bytes", async (t) => {
  const s = await stub(t);
  let closed = false;
  s.responses.push(async (_b, _q, response) => {
    await onceClosed(response);
    closed = true;
    return "{}";
  });
  function onceClosed(response) {
    return new Promise((ok) => response.once("close", ok));
  }
  const b = backend("genai", "sample", "synthetic", s.config.endpoint, "default");
  const result = await review(
    { action: { kind: "command", tool: "shell", args: {} }, evidence: () => ({ cwd: s.work }) },
    () => b,
    performance.now() + 350,
  );
  assert.equal(result.failure, "deadline");
  await new Promise((ok) => setTimeout(ok, 40));
  assert.ok(closed);
  assert.equal(canInspect(20000, 0, 2000, 0, 1024), true);
  assert.equal(canInspect(19999, 0, 2000, 0, 1024), false);
  assert.equal(canInspect(21000, 11000, 2000, 0, 1024), false);
  assert.equal(canInspect(30000, 5000, 100000, 340000, 1024), false);
});

test("invalid prompt bytes and absent assets fail without provider traffic", async (t) => {
  const s = await stub(t);
  fs.cpSync(resolve("dist"), join(s.root, "dist"), { recursive: true });
  fs.cpSync(resolve("prompts"), join(s.root, "prompts"), { recursive: true });
  const script = join(s.root, "dist/integrations/agy/bin.js");
  const path = join(s.root, "prompts/shared/policy.md");
  for (const data of [Buffer.from([255]), " ", null]) {
    if (data === null) fs.unlinkSync(path);
    else fs.writeFileSync(path, data);
    assert.equal(JSON.parse(await s.launch(s.event(), { script })).decision, "force_ask");
    await assert.rejects(s.launch("", { script, args: ["--check-config"] }));
  }
  assert.equal(s.requests.length, 0);
});
test("failed audit serialization cannot override a decided result", async (t) => {
  const s = await stub(t);
  const preload = join(s.root, "fault.mjs");
  fs.writeFileSync(
    preload,
    'const encode=JSON.stringify;JSON.stringify=(x,...args)=>{if(x?.time && x?.decision)throw Error("log");return encode(x,...args)}',
  );
  s.responses.push([verdict("deny")]);
  assert.equal(
    JSON.parse(await s.launch(s.event(), { env: { NODE_OPTIONS: `--import=${preload}` } })).decision,
    "deny",
  );
  assert.equal(fs.statSync(s.log).size, 0);
});
test("empty replies and errors never turn a failed read review into a policy denial", async (t) => {
  const s = await stub(t);
  const read = s.event({ name: "read_file", args: { Path: ".env" } });
  for (const pair of [
    [[], []],
    [[view("note")], "{"],
  ]) {
    s.responses.push(...pair);
    assert.equal(JSON.parse(await s.launch(read)).decision, "force_ask");
    assert.equal(s.audit().technical_stop, false);
    assert.equal(s.audit().verdict, null);
  }
});
for (const wire of ["openai", "genai"])
  test(`${wire} preserves call history and rejects malformed protocol envelopes`, async (t) => {
    const s = await stub(t, wire);
    const q = envelope(wire, [view("note")]);
    s.responses.push(q, [verdict()]);
    await s.launch(s.event());
    const next = s.requests[1].body;
    if (wire === "openai") {
      assert.deepEqual(next.messages[2], q.choices[0].message);
      assert.equal(next.messages[3].tool_call_id, "call0");
    } else assert.deepEqual(next.contents[1], q.candidates[0].content);
    const multi = envelope(wire, [verdict()]);
    const list = multi.choices ?? multi.candidates;
    list.push(list[0]);
    const cut = envelope(wire, [verdict()]);
    if (wire === "openai") cut.choices[0].finish_reason = "length";
    else cut.candidates[0].finishReason = "MAX_TOKENS";
    for (const bad of [multi, cut, JSON.stringify(envelope(wire, [verdict()])).replace("approve", " ")]) {
      s.responses.push(bad);
      assert.equal(JSON.parse(await s.launch(s.event())).decision, "force_ask");
      assert.equal(s.audit().verdict, null);
    }
  });

test("OpenAI normalizes omitted assistant role and tool type for subsequent turns", async (t) => {
  const s = await stub(t, "openai");
  const first = envelope("openai", [view("note")]).choices[0];
  delete first.message.role;
  delete first.message.tool_calls[0].type;
  first.finish_reason = null;
  s.responses.push({ choices: [first] }, [verdict()]);
  assert.equal(JSON.parse(await s.launch(s.event())).decision, "auto_approve");
  const messages = s.requests[1].body.messages;
  assert.equal(messages[2].role, "assistant");
  assert.equal(messages[2].tool_calls[0].type, "function");
  assert.match(messages[3].content, /blue/);
  for (const finish_reason of ["length", "content_filter", "refusal"]) {
    const reply = envelope("openai", [verdict()]);
    reply.choices[0].finish_reason = finish_reason;
    s.responses.push(reply);
    assert.equal(JSON.parse(await s.launch(s.event())).decision, "force_ask");
    assert.equal(s.audit().verdict, null);
  }
  const refusal = envelope("openai", [verdict()]);
  refusal.choices[0].message.refusal = "declined";
  s.responses.push(refusal);
  assert.equal(JSON.parse(await s.launch(s.event())).decision, "force_ask");
  assert.equal(s.audit().verdict, null);
});

test("agy ignores blank path entries and records to a linked directory and existing 0640 log", async (t) => {
  const s = await stub(t);
  const storage = join(s.root, "logs");
  const linked = join(s.root, "linked");
  fs.mkdirSync(storage);
  fs.symlinkSync(storage, linked);
  const log = join(linked, "examined");
  fs.writeFileSync(log, "");
  fs.chmodSync(log, 0o640);
  const result = await s.launch(s.event(command, { cwd: "", workspacePaths: ["", s.work, ""] }), {
    env: { AGY_APPROVE_LOG: log },
  });
  assert.equal(JSON.parse(result).decision, "auto_approve");
  assert.equal(s.requests.length, 1);
  assert.equal(context(s.requests[0].body).cwd, s.work);
  assert.deepEqual(context(s.requests[0].body).workspaces, [s.work]);
  assert.equal(JSON.parse(fs.readFileSync(log, "utf8")).decision, "auto_approve");
  assert.equal(fs.statSync(log).mode & 0o777, 0o640);
});
