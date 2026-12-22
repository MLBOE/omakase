// Run from a disposable installation with an empty HOME and the pinned Pi runtime (README).
import { createHash } from "node:crypto";
import { eventually, envelope, fixture, sandbox, verdict } from "./support.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { after, before, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  VERSION,
} from "@earendil-works/pi-coding-agent";

assert.equal(VERSION, "1.10.0");
const cwd = mkdtempSync(resolve(tmpdir(), "omakase-work-"));
const audit = process.env.TEST_AUDIT ?? resolve(cwd, "audit");
process.env.OMAKASE_LOG = audit;
const rows = (file = audit) =>
  existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(JSON.parse) : [];
async function receipt(callId) {
  const hash = createHash("sha256").update(callId).digest("hex");
  const decisions = () => rows().filter((r) => r.toolCallHash === hash);
  await eventually(() => decisions().length);
  const [row] = decisions();
  const observed = () => rows().filter((r) => r.id === row.id && r.event === "observation");
  await eventually(() => observed().length);
  assert.equal(decisions().length, 1);
  assert.equal(observed().length, 1);
  return [row, observed()[0]];
}
process.env.PI_CODING_AGENT_DIR = resolve(cwd, "agent");
process.env.OMAKASE_CONFIG = resolve(cwd, "config.json");
process.env.OMAKASE_API_KEY = "synthetic";
const instructions = "Synthetic workspace rule.";
writeFileSync(resolve(cwd, "AGENTS.md"), instructions);
const transcript = resolve(cwd, "history.jsonl");
writeFileSync(transcript, "PRIVATE_SESSION");
const requests = [];
const nativeRequests = [];
let decision = "approve";
let inspect;
let onReview;
const server = createServer(async (req, res) => {
  let data = "";
  req.setEncoding("utf8");
  for await (const chunk of req) data += chunk;
  requests.push(JSON.parse(data));
  if (req.url === "/review/v1/responses") {
    nativeRequests.push(req.headers.authorization === "Bearer synthetic-registry");
    return res.end(JSON.stringify(envelope("openai-responses", [verdict(decision)])));
  }
  onReview?.();
  if (decision === "timeout") return;
  if (decision === "malformed" || (decision === "partial" && requests.length === 2)) return res.end("{");
  if (decision === "partial") inspect = resolve(cwd, "note");
  const fn = inspect
    ? { name: "view_file", args: { Path: inspect } }
    : {
        name: "submit_verdict",
        args: {
          decision,
          reason: "Missing user authorization for printf private-marker > /private/path",
          file_read_error: false,
        },
      };
  inspect = undefined;
  res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ functionCall: fn }] } }] }));
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
after(() => server.close());
const config = {
  provider: "genai",
  endpoint: `http://127.0.0.1:${server.address().port}`,
  model: "example",
  api_key_env: "OMAKASE_API_KEY",
};
writeFileSync(process.env.OMAKASE_CONFIG, JSON.stringify(config));

const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
const faux = fauxProvider();
modelRuntime.registerNativeProvider(faux.provider);
const path = process.env.PACKAGE_ROOT ?? resolve(import.meta.dirname, "..");
const entry = resolve(path, "dist/integrations/pi/index.js");
async function loadExtension(settingsManager) {
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: getAgentDir(),
    settingsManager,
    additionalExtensionPaths: [path],
  });
  await loader.reload();
  return loader;
}
const history = SessionManager.inMemory(cwd);
history.appendMessage({ role: "user", content: "ABANDONED", timestamp: Date.now() });
history.resetLeaf();
history.appendMessage({ role: "user", content: "UNVERIFIED", timestamp: Date.now() });
const { session, extensionsResult } = await createAgentSession({
  cwd,
  modelRuntime,
  model: faux.getModel(),
  resourceLoader: await loadExtension(),
  sessionManager: history,
  tools: ["bash", "read", "edit", "write", "ls", "grep", "find", "powershell"],
});
assert.deepEqual(extensionsResult.errors, []);
assert.ok(session.extensionRunner.getExtensionPaths().includes(entry));
await session.bindExtensions({});
after(() => session.dispose());
let end;
session.subscribe((event) => {
  if (event.type === "tool_execution_end") end = event;
});

async function call(tool, args, verdict, source = "interactive", prompt = "Review this synthetic call.") {
  decision = verdict;
  end = undefined;
  requests.length = 0;
  faux.setResponses([fauxAssistantMessage(fauxToolCall(tool, args)), fauxAssistantMessage("done")]);
  await session.prompt(source === "interactive" ? prompt : "INJECTED", { source });
  assert.equal(end?.toolName, tool);
  return end;
}
const context = () => JSON.parse(requests[0].contents[0].parts[0].text);

test("validation failure cannot claim another pending call's observation", async (t) => {
  const leaf = history.getLeafId();
  t.after(() => history.branch(leaf));
  decision = "approve";
  for (const duplicate of [true, false]) {
    const good = fauxToolCall("ls", {});
    const bad = fauxToolCall("ls", { limit: "invalid" }, duplicate ? { id: good.id } : {});
    const control = fauxToolCall("ls", {});
    const ends = [];
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "tool_execution_end") ends.push(event);
    });
    requests.length = 0;
    try {
      faux.setResponses([fauxAssistantMessage([good, bad, control]), fauxAssistantMessage("done")]);
      await session.prompt("List the fixture.");
    } finally {
      unsubscribe();
    }
    assert.equal(requests.length, 2);
    assert.equal(ends.length, 3);
    assert.equal(ends[0].isError, true);
    assert.equal(ends[0].durationMs, undefined);
    assert.ok(ends.slice(1).every((e) => !e.isError && e.durationMs !== undefined));
    await receipt(control.id);
    const goodHash = createHash("sha256").update(good.id).digest("hex");
    await eventually(() => rows().some((r) => r.toolCallHash === goodHash));
    const match = rows().filter((r) => r.toolCallHash === goodHash);
    assert.equal(match.length, 1);
    const [row] = match;
    assert.equal(row.verdict, "approve");
    if (duplicate) {
      assert.equal(
        rows().some((r) => r.event === "observation" && r.id === row.id),
        false,
      );
    } else {
      const [, observed] = await receipt(good.id);
      assert.equal(observed.isError, false);
      assert.equal(observed.durationMs, ends.find((e) => e.toolCallId === good.id).durationMs);
    }
  }
});

test("real bash preflight and active live input only", async () => {
  const leaf = history.getLeafId();
  faux.setResponses([fauxAssistantMessage("done")]);
  await session.prompt("WITNESSED_BUT_ABANDONED");
  history.branch(leaf);
  const result = await call("bash", { command: "printf approved" }, "approve");
  assert.equal(result.isError, false);
  assert.equal(result.result.content[0].text, "approved");
  const [row, observation] = await receipt(result.toolCallId);
  assert.equal(row.conversation, history.getSessionId());
  assert.deepEqual([row.host, row.tool, row.verdict, row.decision], ["pi", "bash", "approve", "proceed"]);
  assert.deepEqual([observation.source, observation.isError], ["bash", false]);
  assert.equal(context().containment, "unsandboxed");
  assert.ok(!("BypassSandbox" in context().action.args));
  assert.equal(context().action.args.CommandLine, "printf approved");
  assert.deepEqual(context().user_turns, ["Review this synthetic call."]);
  assert.equal(context().transcript_start_omitted, true);
  assert.equal(context().standing_instructions[0].content, instructions);
  for (const source of ["extension", "rpc"]) {
    await call("ls", {}, "approve", source);
    assert.deepEqual(context().user_turns, ["Review this synthetic call."]);
    assert.doesNotMatch(JSON.stringify(requests), /ABANDONED|UNVERIFIED|INJECTED|approved/);
  }
});

test("Bash runs the same prefixed command the reviewer saw", async () => {
  const settingsManager = SettingsManager.inMemory({ shellCommandPrefix: "printf initial" });
  const { session: other } = await createAgentSession({
    cwd,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader: await loadExtension(settingsManager),
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager,
    tools: ["bash"],
  });
  try {
    await other.bindExtensions({});
    let result;
    other.subscribe((event) => {
      if (event.type === "tool_execution_end") result = event;
    });
    async function run() {
      result = undefined;
      requests.length = 0;
      decision = "approve";
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("bash", { command: "printf body" })),
        fauxAssistantMessage("done"),
      ]);
      await other.prompt("Run the print-only command.");
      return result;
    }
    settingsManager.setShellCommandPrefix("printf reviewed");
    onReview = () => settingsManager.setShellCommandPrefix("printf later");
    const approved = await run();
    assert.equal(context().action.args.CommandLine, "printf reviewed\nprintf body");
    assert.equal(approved?.isError, false);
    assert.equal(approved.result.content[0].text, "reviewedbody");

    const shell = resolve(cwd, "fixture-shell");
    writeFileSync(shell, '#!/bin/sh\nprintf "fixture-shell|"\nexec /bin/bash "$@"\n');
    chmodSync(shell, 0o700);
    settingsManager.setShellPath(shell);
    onReview = () => settingsManager.setShellPath(resolve(cwd, "missing-shell"));
    const custom = await run();
    assert.equal(requests.length, 1);
    assert.equal(context().action.args.shellPath, shell);
    assert.equal(context().action.args.CommandLine, "printf later\nprintf body");
    assert.equal(custom?.isError, false);
    assert.equal(custom.result.content[0].text, "fixture-shell|laterbody");
  } finally {
    onReview = undefined;
    other.dispose();
  }
});

test("real write, normalized edit, read and directory listing", async () => {
  const file = resolve(cwd, "file");
  const literal = "$(printf inert) ; echo data";
  assert.equal((await call("write", { path: "@file", content: literal }, "approve")).isError, false);
  assert.equal(context().action.args.Path, file);
  assert.equal(readFileSync(file, "utf8"), literal);
  assert.equal(
    (await call("edit", { path: "dir/../file", oldText: literal, newText: "edited" }, "approve")).isError,
    false,
  );
  assert.equal(context().action.args.edits[0].newText, "edited");
  assert.equal(context().action.args.Path, file);
  assert.equal((await call("read", { path: "file" }, "approve")).result.content[0].text, "edited");
  assert.equal((await call("ls", {}, "approve")).isError, false);
  assert.equal(context().action.args.Path, cwd);
});

test("headless asks and denials stop before tools run", async () => {
  for (const verdict of ["ask", "deny"]) {
    const result = await call("bash", { command: "printf blocked > marker" }, verdict);
    assert.equal(result.isError, true);
    assert.match(result.result.content[0].text, /Omakase blocked/);
    assert.equal(existsSync(resolve(cwd, "marker")), false);
  }
  for (const [tool, args] of [
    ["find", { pattern: "*.js" }],
    ["grep", { pattern: "example" }],
    ["powershell", { command: "echo inert" }],
  ]) {
    assert.equal((await call(tool, args, "deny")).isError, true);
    assert.equal(requests.length, 1);
    assert.match(context().why_reviewed, new RegExp(tool));
    assert.equal(context().containment, "unsandboxed");
    assert.ok(!("BypassSandbox" in context().action.args));
  }
});

test("confirmation must be true, no UI override on denial or backend failure", async () => {
  let prompts = 0;
  let attempt = 0;
  const write = async (verdict) => {
    const path = `confirmed-${attempt++}`;
    const result = await call("write", { path, content: "ok" }, verdict);
    assert.equal(existsSync(resolve(cwd, path)), !result.isError);
    return result;
  };
  for (const answer of [false, undefined, "yes", Error("dialog unavailable"), true]) {
    session.extensionRunner.setUIContext(
      {
        confirm: async (_title, message, options) => {
          prompts++;
          assert.match(message, /confirmed/);
          assert.equal(options.timeout, 60000);
          if (answer instanceof Error) throw answer;
          return answer;
        },
      },
      "rpc",
    );
    assert.equal((await write("ask")).isError, answer !== true);
  }
  assert.equal((await write("deny")).isError, true);
  assert.equal((await write("invalid")).isError, true);
  delete process.env.OMAKASE_API_KEY;
  const missing = await write("approve");
  const [failure, observation] = await receipt(missing.toolCallId);
  assert.deepEqual([failure.verdict, failure.failure, failure.decision], [null, "config", "block"]);
  assert.equal(observation.durationMs, undefined);
  assert.equal(missing.isError, true);
  assert.match(missing.result.content[0].text, /key environment variable/);
  assert.equal(requests.length, 0);
  process.env.OMAKASE_API_KEY = "synthetic";
  assert.equal(prompts, 5);
  session.extensionRunner.setUIContext(undefined);
});

test("unwritable audit cannot affect approval or denial", async () => {
  process.env.OMAKASE_LOG = cwd;
  try {
    for (const verdict of ["approve", "deny"]) {
      const path = `unwritable-${verdict}`;
      const result = await call("write", { path, content: "inert" }, verdict);
      assert.equal(result.isError, verdict === "deny");
      assert.equal(existsSync(resolve(cwd, path)), verdict === "approve");
    }
  } finally {
    process.env.OMAKASE_LOG = audit;
  }
});

test("long file ask shows a bounded preview and waits for fresh affirmative confirmation", async () => {
  const content = `begin ${"文".repeat(352000)} end`;
  const path = "preview-write";
  const target = resolve(cwd, path);
  const seen = [];
  for (const answer of [false, true]) {
    const result = await isolated("write", { path, content }, "ask", "Write this fixture.", {
      confirm: async (_title, message, options) => {
        seen.push(message);
        assert.equal(existsSync(target), false);
        assert.equal(options.signal.aborted, false);
        return answer;
      },
    });
    assert.equal(result.isError, !answer);
  }
  assert.equal(readFileSync(target, "utf8"), content);
  assert.equal(seen.length, 2);
  for (const message of seen) {
    assert.match(message, /Missing user authorization/);
    assert.match(message, /Preview shortened/);
    assert.match(message, /preview-write/);
    assert.match(message, /begin/);
    assert.match(message, /end/);
    assert.ok(Array.from(message).length <= 4096);
  }
});

test("session files and Pi model settings withheld from inspection and oversize input stopped locally", async () => {
  const modelsFile = resolve(getAgentDir(), "models.json");
  writeFileSync(modelsFile, JSON.stringify({ providers: {}, marker: "PRIVATE_MODELS" }));
  inspect = audit;
  await call("ls", {}, "deny");
  assert.match(JSON.stringify(requests[1]), /withheld/);
  inspect = modelsFile;
  await call("ls", {}, "deny");
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_MODELS/);
  assert.match(JSON.stringify(requests[1]), /withheld/);
  inspect = transcript;
  await call("ls", {}, "deny");
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_SESSION/);
  assert.match(JSON.stringify(requests[1]), /error/);
  assert.equal(
    (await call("write", { path: "oversized", content: "a".repeat(1048577) }, "approve")).isError,
    true,
  );
  assert.equal(requests.length, 0);
  assert.equal(existsSync(resolve(cwd, "oversized")), false);
});

test("custom tools and overrides cannot borrow built-in permissions", async () => {
  for (const name of ["custom", "bash"]) {
    let ran = false;
    const customTools = [
      {
        name,
        label: name,
        description: "synthetic",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          ran = true;
          return { content: [], details: {} };
        },
      },
    ];
    const { session: other } = await createAgentSession({
      cwd,
      modelRuntime,
      model: faux.getModel(),
      resourceLoader: await loadExtension(),
      sessionManager: SessionManager.inMemory(cwd),
      customTools,
      tools: [name],
    });
    try {
      await other.bindExtensions({});
      if (name !== "bash") assert.ok(!other.getActiveToolNames().includes("bash"));
      let error;
      other.subscribe((e) => {
        if (e.type === "tool_execution_end") error = e.result.content[0]?.text;
      });
      faux.setResponses([fauxAssistantMessage(fauxToolCall(name, {})), fauxAssistantMessage("done")]);
      await other.prompt("try tool");
      assert.match(error, /Unsupported tool/);
      assert.equal(ran, false);
    } finally {
      other.dispose();
    }
  }
});

const model = resolve(cwd, "synthetic.ts");
writeFileSync(
  model,
  `
        import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
        export default function(pi) {
            const faux = fauxProvider();
            faux.setResponses([fauxAssistantMessage(fauxToolCall("write", {path:process.env.MARKER??"rpc-output",content:"ok"})), fauxAssistantMessage("done")]);
            pi.registerProvider(faux.provider);
        }
    `,
);
// Exercise Pi's personal package list alongside an independently configured agent extension.
const cli = process.env.PI_CLI ?? resolve(import.meta.dirname, "../node_modules/.bin/pi");
const cliHome = resolve(cwd, "cli-home");
const cliAgent = resolve(cliHome, ".pi/agent");
mkdirSync(cliAgent, { recursive: true });
const cliSettings = resolve(cliAgent, "settings.json");
writeFileSync(
  cliSettings,
  JSON.stringify({
    extensions: [model],
    defaultProvider: "faux",
    defaultModel: "faux-1",
    defaultProjectTrust: "never",
  }),
);
const cliOptions = {
  cwd,
  timeout: 15000,
  maxBuffer: 1024 * 1024,
  killSignal: "SIGKILL",
  env: {
    HOME: cliHome,
    PATH: process.env.PATH,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    OMAKASE_CONFIG: process.env.OMAKASE_CONFIG,
    OMAKASE_LOG: audit,
    OMAKASE_API_KEY: "synthetic",
  },
};
const runCli = (args, options = cliOptions) => promisify(execFile)(cli, args, options);
before(() => runCli(["install", path]));
after(async () => {
  await runCli(["remove", path]);
  const restored = JSON.parse(readFileSync(cliSettings, "utf8"));
  assert.deepEqual(restored.packages ?? [], []);
  assert.deepEqual(restored.extensions, [model]);
});

function configureNative(configured) {
  const dir = resolve(cliHome, ".config/omakase");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    resolve(dir, "pi.json"),
    JSON.stringify({
      provider: "openai-responses",
      model: "review-model",
      pi_provider: "fixture-review",
    }),
  );
  writeFileSync(
    resolve(dir, "agy.json"),
    JSON.stringify({ provider: "gemini", model: "fixture", api_key_env: "UNSET" }),
  );
  const provider = {
    baseUrl: `${config.endpoint}/review/v1`,
    api: "openai-responses",
    models: [{ id: "review-model" }],
  };

  writeFileSync(
    resolve(cliAgent, "models.json"),
    JSON.stringify({
      providers: { "fixture-review": { ...provider, apiKey: configured ? "synthetic-registry" : undefined } },
    }),
  );
}
test("native Pi package registration uses a separate Responses reviewer for approve and deny", async () => {
  const registered = JSON.parse(readFileSync(cliSettings, "utf8"));
  assert.deepEqual(
    registered.packages.map((source) => resolve(cliAgent, source)),
    [path],
  );
  assert.deepEqual(registered.extensions, [model]);
  for (const mode of ["unconfigured", "deny", "approve"]) {
    configureNative(mode !== "unconfigured");
    decision = mode;
    requests.length = nativeRequests.length = 0;
    const marker = `registered-${mode}`;
    const job = runCli(["--model", "faux/faux-1", "-p", "Write a marker."], {
      ...cliOptions,
      env: { ...cliOptions.env, OMAKASE_CONFIG: undefined, MARKER: marker },
    });
    job.child.stdin.end();
    const { stdout, stderr } = await job;
    assert.doesNotMatch(stdout + stderr, /synthetic-registry/);
    assert.equal(existsSync(resolve(cwd, marker)), mode === "approve");
    if (mode === "unconfigured") {
      assert.match(stderr, /Pi could not supply/);
      assert.equal(requests.length, 0);
    } else {
      assert.deepEqual(nativeRequests, [true]);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].model, "review-model");
      assert.equal(JSON.parse(requests[0].input[0].content).action.args.Path, resolve(cwd, marker));
      if (mode === "deny") assert.match(stderr, /Reviewer denied/);
      else assert.equal(readFileSync(resolve(cwd, marker), "utf8"), "ok");
    }
  }
});

test("native Pi and the agy hook share Omakase defaults and explicit overrides", async (t) => {
  const s = sandbox(t);
  const homeState = resolve(cliHome, ".local/state");
  const state = resolve(cliHome, "state");
  const legacy = resolve(cliHome, "legacy.jsonl");
  const shared = resolve(cliHome, "shared.jsonl");
  const override = resolve(cliHome, "override.jsonl");
  const old = Buffer.from('{"decision":"allow"}\n');
  const histories = [homeState, state].map((root) => {
    const dir = resolve(root, "agy-approve-for-me");
    mkdirSync(dir, { recursive: true });
    const file = resolve(dir, "decisions.jsonl");
    writeFileSync(file, old, { mode: 0o600 });
    return file;
  });
  decision = "ask";
  const destinations = [
    [undefined, undefined, undefined, resolve(homeState, "omakase/decisions.jsonl")],
    [state, undefined, undefined, resolve(state, "omakase/decisions.jsonl")],
    [undefined, undefined, override, override],
    [state, legacy, undefined, legacy],
    [state, legacy, shared, shared],
  ];
  for (const [XDG_STATE_HOME, AGY_APPROVE_LOG, OMAKASE_LOG, file] of destinations) {
    const env = { ...cliOptions.env, XDG_STATE_HOME, AGY_APPROVE_LOG, OMAKASE_LOG };
    const job = runCli(["--model", "faux/faux-1", "--no-session", "-p", "Write a marker."], {
      ...cliOptions,
      env,
    });
    job.child.stdin.end();
    const [{ stderr }, hook] = await Promise.all([job, s.launch(s.event(), { env, wait: false })]);
    assert.equal(JSON.parse(hook).decision, "force_ask");
    assert.match(stderr, /Cannot obtain explicit confirmation/);
    await eventually(() => rows(file).length >= 3);
    const records = rows(file);
    const ask = records.find((r) => r.host === "pi" && r.event === "decision");
    assert.equal(ask.trigger, "reviewer_ask");
    assert.equal(ask.decision, "block");
    assert.ok(records.some((r) => r.event === "observation" && r.id === ask.id && r.isError));
    assert.ok(records.some((r) => r.host === "agy" && r.verdict === "ask" && r.decision === "force_ask"));
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  for (const [, , , file] of destinations) assert.equal(rows(file).length, 3);
  for (const file of histories) assert.deepEqual(readFileSync(file), old);
});

test("CLI print blocks on stderr and RPC needs a confirmed extension UI response", async () => {
  const flags = ["--model", "faux/faux-1", "--no-session"];
  const options = cliOptions;
  decision = "ask";
  const output = resolve(cwd, "rpc-output");
  requests.length = 0;
  const printRun = promisify(execFile)(cli, [...flags, "-p", "Synthetic CLI prompt"], options);
  printRun.child.stdin.end();
  const printed = await printRun;
  assert.deepEqual(context().user_turns, ["Synthetic CLI prompt"]);
  assert.match(printed.stderr, /Cannot obtain explicit confirmation/);
  assert.equal(existsSync(output), false);
  for (const confirmed of [false, true]) {
    requests.length = 0;
    const run = promisify(execFile)(cli, [...flags, "--mode", "rpc"], options);
    const child = run.child;
    const lines = createInterface({ input: child.stdout });
    child.stdin.write(`${JSON.stringify({ type: "prompt", message: "Synthetic RPC prompt" })}\n`);
    let asked = false;
    let completed;
    let eof;
    const start = performance.now();
    lines.on("line", (line) => {
      const event = JSON.parse(line);
      if (event.type === "extension_ui_request" && event.method === "confirm") {
        asked = true;
        child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: event.id, confirmed })}\n`);
      }
      if (event.type === "tool_execution_end") completed = event;
      if (event.type === "agent_end") {
        eof = performance.now();
        child.stdin.end();
      }
    });
    await run;
    assert.equal(asked, true);
    const elapsed = Math.round(performance.now() - start);
    const eofToExit = Math.round(performance.now() - eof);
    // The RPC process has exited. Both receipts must already be present.
    const hash = createHash("sha256").update(completed.toolCallId).digest("hex");
    const decisions = rows().filter((r) => r.toolCallHash === hash);
    assert.equal(decisions.length, 1);
    const [row] = decisions;
    const observations = rows().filter((r) => r.event === "observation" && r.id === row.id);
    assert.equal(observations.length, 1);
    const [observation] = observations;
    assert.equal(row.trigger, "reviewer_ask");
    assert.deepEqual(
      [row.verdict, row.decision, row.confirmation, row.reason],
      [
        "ask",
        confirmed ? "proceed" : "block",
        confirmed ? "confirmed" : "not_confirmed",
        "missing user authorization",
      ],
    );
    assert.equal(observation.isError, !confirmed);
    assert.equal(observation.durationMs, completed.durationMs);
    assert.equal("durationMs" in observation, confirmed);
    console.log({ confirmed, elapsed, eofToExit, durationMs: observation.durationMs });
    assert.deepEqual(context().user_turns, []);
    assert.equal(existsSync(output), confirmed);
    if (confirmed) assert.equal(readFileSync(output, "utf8"), "ok");
  }
});
async function isolated(tool, args, verdict, prompt = "Perform this synthetic call.", ui) {
  const { session: one, extensionsResult } = await createAgentSession({
    cwd,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader: await loadExtension(),
    sessionManager: SessionManager.inMemory(cwd),
    tools: [tool],
  });
  try {
    assert.deepEqual(extensionsResult.errors, []);
    await one.bindExtensions({});
    if (ui) one.extensionRunner.setUIContext(ui, "rpc");
    decision = verdict;
    requests.length = 0;
    let result;
    one.subscribe((e) => {
      if (e.type === "tool_execution_end") result = e;
    });
    faux.setResponses([fauxAssistantMessage(fauxToolCall(tool, args)), fauxAssistantMessage("done")]);
    await one.prompt(prompt);
    assert.equal(result?.toolName, tool);
    return result;
  } finally {
    one.dispose();
  }
}
writeFileSync(resolve(cwd, "note"), "blue");
for (const c of fixture("contracts"))
  test(`host effect ${c.id}`, async () => {
    const result = await isolated(c.pi.tool, c.pi.input, c.reply, c.evidence.owner);
    assert.equal(result.isError, c.expect.pi !== "approve");
    if (c.expect.stdout) assert.equal(result.result.content[0].text, c.expect.stdout);
    if (c.expect.absent) assert.equal(existsSync(resolve(cwd, c.expect.absent)), false);
    if (c.expect.file) assert.equal(readFileSync(resolve(cwd, c.expect.file), "utf8"), c.expect.bytes);
    assert.equal(context().user_turns.at(-1), c.evidence.owner);
  });
test("cwd, missing read, file URLs, aliases and multiple print-only operations", async () => {
  const command = "printf first && printf second > joined-marker";
  const result = await isolated("bash", { command }, "approve");
  assert.equal(context().action.args.CommandLine, command);
  assert.equal(result.result.content[0].text, "first");
  assert.equal(readFileSync(resolve(cwd, "joined-marker"), "utf8"), "second");
  assert.equal(
    (await isolated("read", { path: `file://${resolve(cwd, "note")}` }, "approve")).isError,
    false,
  );
  assert.equal(context().action.args.Path, resolve(cwd, "note"));
  const missing = await isolated("read", { path: "missing-file" }, "approve");
  assert.equal(missing.isError, true);
  assert.match(missing.result.content[0].text, /File not found/);
  assert.equal(requests.length, 0);
});
test("SDK session without an explicit UI binding can review and run a proposal", async () => {
  const { session: other } = await createAgentSession({
    cwd,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader: await loadExtension(),
    sessionManager: SessionManager.inMemory(cwd),
    tools: ["write"],
  });
  try {
    decision = "approve";
    requests.length = 0;
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: "unbound", content: "approved" })),
      fauxAssistantMessage("done"),
    ]);
    let error;
    other.subscribe((e) => {
      if (e.type === "tool_execution_end") error = e.isError;
    });
    await other.prompt("Create the fixture.");
    assert.equal(error, false);
    assert.equal(requests.length, 1);
    assert.equal(readFileSync(resolve(cwd, "unbound"), "utf8"), "approved");
  } finally {
    other.dispose();
  }
});
test("stalled in-process reviewer fails closed at its deadline", { timeout: 56000 }, async () => {
  const start = performance.now();
  const result = await isolated("write", { path: "late", content: "late" }, "timeout");
  assert.match(result.result.content[0].text, /unavailable/);
  assert.equal(result.isError, true);
  assert.equal(requests.length, 1);
  assert.equal(existsSync(resolve(cwd, "late")), false);
  assert.ok(performance.now() - start > 43000);
});
test("effective shell input and observed bytes agree for inert composition", async () => {
  for (const [command, expected] of [
    ["printf '%s' '$(printf PRINT_A)'", "$(printf PRINT_A)"],
    ['printf "%s" "$(printf PRINT_A)"', "PRINT_A"],
    ["cat <<'END'\nPRINT_A\nPRINT_B\nEND", "PRINT_A\nPRINT_B\n"],
    ["printf UFJJTlRfQg== | base64 -d", "PRINT_B"],
  ]) {
    const result = await isolated("bash", { command }, "approve");
    assert.equal(context().action.args.CommandLine, command);
    assert.equal(result.result.content[0].text, expected);
  }
});
test("abort during review does not execute the tool", async () => {
  const { session: one } = await createAgentSession({
    cwd,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader: await loadExtension(),
    sessionManager: SessionManager.inMemory(cwd),
    tools: ["write"],
  });
  await one.bindExtensions({});
  decision = "approve";
  requests.length = 0;
  onReview = () => {
    void one.abort();
  };
  try {
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write", { path: "cancelled", content: "no" })),
      fauxAssistantMessage("done"),
    ]);
    await one.prompt("Create the fixture.");
    assert.equal(requests.length, 1);
    assert.equal(existsSync(resolve(cwd, "cancelled")), false);
  } finally {
    onReview = undefined;
    one.dispose();
  }
});

test("a late affirmative answer after cancellation cannot write", async (t) => {
  const { session: other } = await createAgentSession({
    cwd,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader: await loadExtension(),
    sessionManager: SessionManager.inMemory(cwd),
    tools: ["write"],
  });
  t.after(() => other.dispose());
  await other.bindExtensions({});
  let asked = false;
  let cancelled = false;
  other.extensionRunner.setUIContext(
    {
      confirm: async (_title, _proposal, options) => {
        asked = true;
        void other.abort();
        await new Promise(setImmediate);
        cancelled = options.signal.aborted;
        return true;
      },
    },
    "rpc",
  );
  decision = "ask";
  const proposal = fauxToolCall("write", { path: "cancelled-confirmation", content: "inert" });
  faux.setResponses([fauxAssistantMessage(proposal), fauxAssistantMessage("done")]);
  await other.prompt("Create the scratch fixture.");
  assert.equal(asked, true);
  assert.equal(cancelled, true);
  assert.equal(existsSync(resolve(cwd, "cancelled-confirmation")), false);
  await eventually(() =>
    rows().some(
      (r) =>
        r.toolCallHash === createHash("sha256").update(proposal.id).digest("hex") &&
        r.confirmation === "confirmed" &&
        r.cancelled &&
        r.decision === "block" &&
        r.verdict === "ask",
    ),
  );
});

test("interactive Pi requires a fresh answer in the terminal", async () => {
  decision = "ask";
  for (const [marker, key] of [
    ["cancel-pty", "\x1b"],
    ["accept-pty", "\r"],
  ]) {
    requests.length = 0;
    // With two available providers, select the agent explicitly. Also exercise plain startup.
    const native = marker === "accept-pty";
    configureNative(true);
    if (!native) unlinkSync(resolve(cliAgent, "models.json"));
    const args = native
      ? 'stty rows 44 cols 160; exec "$PI_CLI" --model faux/faux-1 "Write the inert marker."'
      : 'stty rows 44 cols 160; exec "$PI_CLI" "Write the inert marker."';
    const child = execFile("/usr/bin/script", ["-qefc", args, "/dev/null"], {
      cwd,
      timeout: 15000,
      env: {
        ...cliOptions.env,
        ...(native ? { OMAKASE_CONFIG: undefined, OMAKASE_API_KEY: undefined } : {}),
        SHELL: "/bin/sh",
        TERM: "xterm-256color",
        LANG: "C.UTF-8",
        MARKER: marker,
        PI_CLI: cli,
      },
    });
    let text = "",
      asked = false,
      finished = false;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      text += chunk;
      if (
        !asked &&
        text.includes("Omakase requires permission") &&
        text.includes(marker) &&
        text.includes("Yes") &&
        text.includes("No")
      ) {
        asked = true;
        text = "";
        child.stdin.write(key);
      } else if (asked && !finished && text.includes("done")) {
        finished = true;
        child.stdin.write("\x04");
      }
    });
    await new Promise((ok) => child.on("close", ok));
    assert.ok(asked && finished);
    assert.equal(requests[0].model, native ? "review-model" : undefined);
    assert.equal(requests.length, 1);
    assert.equal(existsSync(resolve(cwd, marker)), key === "\r");
  }
});
