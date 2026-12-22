import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { hash } from "../dist/core/paths.js";
import { command, context, eventually, sandbox, stub, verdict, view } from "./support.mjs";

const rows = (file) =>
  fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];

// Drive the actual adapter with injected native fields and delayed/duplicate events.
async function pi(t, s, dist = resolve("dist")) {
  const saved = process.env;
  process.env = { ...saved, ...s.env };
  t.after(() => {
    process.env = saved;
  });
  const handlers = {};
  const { default: extension } = await import(join(dist, "integrations/pi/index.js"));
  extension({
    on(name, handler) {
      handlers[name] = handler;
    },
    registerTool() {},
    getAllTools: () => [{ name: "ls", sourceInfo: { source: "builtin", path: "builtin:ls" } }],
  });
  let prompts = 0;
  const ctx = {
    cwd: s.work,
    hasUI: true,
    sessionManager: { getBranch: () => [], getSessionDir: () => undefined },
    ui: {
      confirm: async () => {
        prompts++;
        return true;
      },
    },
  };
  return {
    prompts: () => prompts,
    call: (toolCallId) => {
      handlers.tool_execution_start({ toolCallId, toolName: "ls" });
      return handlers.tool_call({ toolCallId, toolName: "ls", input: {} }, ctx);
    },
    end: (toolCallId) => handlers.tool_execution_end({ toolCallId, toolName: "ls", isError: true }),
    reset: handlers.session_shutdown,
  };
}

test("one private destination joins native calls without copying input or inventing missing fields", async (t) => {
  const s = await stub(t);
  const adapter = await pi(t, s);
  const file = join(s.work, "ledger");
  process.env.OMAKASE_LOG = file;
  const env = { OMAKASE_LOG: file };
  const ask = verdict("ask");
  ask.args.reason =
    "Missing authorization. Authorization: Bearer private-key\nX-Custom: orange\n" +
    "printf private-marker > /tmp/secret ; user said violet. https://example.org/?token=amber";
  const id = "provider/opaque:private-key";
  s.responses.push([ask]);
  assert.equal(await adapter.call(id), undefined);
  adapter.end(id);
  adapter.end(id);
  await adapter.call();
  adapter.end();
  await adapter.call("old");
  void adapter.reset();
  adapter.end("old");
  await Promise.all(
    Array.from({ length: 6 }, (_, stepIdx) =>
      s.launch(s.event({ name: "private-tool", args: {} }, { stepIdx, conversationId: "private-session" }), {
        env,
        wait: false,
      }),
    ),
  );
  await eventually(() => rows(file).length >= 10);
  const all = rows(file);
  const decisions = all.filter((r) => r.event === "decision");
  assert.equal(all.length, 10);
  assert.equal(new Set(decisions.map((r) => r.id)).size, 9);
  assert.equal(
    decisions.filter((r) => r.path === "defer" && r.decision === "allow" && r.verdict === null).length,
    6,
  );
  const row = decisions.find((r) => r.toolCallHash === hash(id));
  assert.deepEqual(
    [row.verdict, row.decision, row.reason, row.confirmation],
    ["ask", "proceed", "unknown", "confirmed"],
  );
  assert.equal(all.find((r) => r.event === "observation").id, row.id);
  assert.ok(decisions.some((r) => r.host === "pi" && !r.toolCallHash && r.reason === "unknown"));
  assert.doesNotMatch(
    JSON.stringify(all),
    /private|orange|printf|tmp|violet|example|amber|conversation|Bearer|X-Custom/,
  );
  assert.equal(fs.existsSync(s.log), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const link = join(s.work, "alias");
  fs.symlinkSync(file, link);
  s.responses.push([view(link), view(file)], [verdict("deny")]);
  const result = await s.launch(s.event({ name: "write_file", args: { Path: link } }), { env });
  assert.equal(JSON.parse(result).decision, "deny");
  assert.equal(JSON.stringify(s.requests.at(-1)).match(/evidence was withheld/g).length, 2);
  fs.linkSync(file, join(s.work, "hard"));
  s.responses.push([view("hard")], [verdict("deny")]);
  await adapter.call("check");
  assert.match(JSON.stringify(s.requests.at(-1)), /withheld/);
});

test("append rejects redirected, multiply linked and exposed files without fallback", (t) => {
  const s = sandbox(t);
  const file = join(s.work, "target");
  const write = (path) =>
    execFileSync(process.execPath, [resolve("dist/core/append.js")], {
      env: { ...s.env, OMAKASE_LOG: path },
      input: JSON.stringify({ event: "decision", host: "agy", id: "test", audit: {}, decision: "allow" }),
    });
  fs.writeFileSync(file, "", { mode: 0o600 });
  fs.symlinkSync(file, join(s.work, "link"));
  fs.symlinkSync(s.work, join(s.root, "redirect"));
  write(join(s.work, "link"));
  write(join(s.root, "redirect/target"));
  fs.chmodSync(file, 0o644);
  write(file);
  fs.chmodSync(file, 0o600);
  fs.linkSync(file, join(s.work, "second"));
  write(file);
  assert.equal(fs.statSync(file).size, 0);
  assert.equal(fs.existsSync(s.log), false);
  write(s.log);
  assert.equal(s.audit().decision, "allow");
});

for (const mode of ["home", "xdg", "shared", "legacy", "both", "explicit default"]) {
  test(`audit inspection protects active and former files with ${mode}`, async (t) => {
    const s = await stub(t);
    if (mode === "home") s.env.XDG_STATE_HOME = undefined;
    const state = s.env.XDG_STATE_HOME ?? join(s.home, ".local/state");
    const current = join(state, "omakase/decisions.jsonl");
    const former = join(state, "agy-approve-for-me/decisions.jsonl");
    s.env.AGY_APPROVE_LOG = ["legacy", "both"].includes(mode) ? s.log : undefined;
    s.env.OMAKASE_LOG = ["shared", "both"].includes(mode) ? join(s.root, "shared") : undefined;
    if (mode === "explicit default") s.env.OMAKASE_LOG = current;
    const active = s.env.OMAKASE_LOG ?? s.env.AGY_APPROVE_LOG ?? current;
    const seed = '{"time":"1999-07-06T05:04:03Z","decision":"allow"}\n';
    const inspect = [active, former].flatMap((file, i) => {
      fs.mkdirSync(join(file, ".."), { recursive: true });
      fs.writeFileSync(file, seed, { mode: 0o600 });
      const link = join(s.work, `alias-${i}`);
      fs.symlinkSync(file, link);
      return [view(file), view(link)];
    });
    const adapter = await pi(t, s);
    for (const host of ["agy", "pi"]) {
      s.responses.push(inspect, [verdict("deny")]);
      if (host === "agy")
        assert.equal(JSON.parse(await s.launch(s.event(), { wait: false })).decision, "deny");
      else assert.equal((await adapter.call(mode)).block, true);
      const evidence = JSON.stringify(s.requests.at(-1).body);
      assert.equal(evidence.match(/evidence was withheld/g)?.length, 4);
      assert.doesNotMatch(evidence, /1999-07-06/);
      await eventually(() => rows(active).some((row) => row.host === host));
    }
    assert.deepEqual(
      rows(active)
        .slice(1)
        .map((row) => [row.host, row.verdict, row.decision]),
      [
        ["agy", "deny", "deny"],
        ["pi", "deny", "block"],
      ],
    );
    assert.equal(fs.readFileSync(former, "utf8"), seed);
  });
}

test("default omits linked history, retry records once, missing worker falls back at bin", async (t) => {
  const s = await stub(t);
  delete s.env.AGY_APPROVE_LOG;
  const file = join(s.env.XDG_STATE_HOME, "omakase/decisions.jsonl");
  const history = join(s.env.XDG_STATE_HOME, "agy-approve-for-me/decisions.jsonl");
  fs.mkdirSync(s.env.XDG_STATE_HOME);
  fs.symlinkSync(s.work, join(s.env.XDG_STATE_HOME, "agy-approve-for-me"));
  const old = '{"time":"1999-07-06T05:04:03Z","decision":"allow"}\n';
  fs.writeFileSync(history, old, { mode: 0o600 });
  s.responses.push(503, [verdict("deny")]);
  await s.launch(s.event(command, { stepIdx: 0, transcriptPath: history }), { wait: false });
  const evidence = context(s.requests.at(-1).body);
  assert.equal(evidence.transcript_start_omitted, true);
  assert.equal(evidence.transcript_gaps, undefined);
  assert.deepEqual(evidence.user_turns, []);
  assert.doesNotMatch(JSON.stringify(s.requests), /1999-07-06/);
  await eventually(() => rows(file).length === 1);
  const [row] = rows(file);
  assert.deepEqual([row.step, row.attempts, row.verdict, row.decision], [0, 2, "deny", "deny"]);
  s.responses.push([view(file), view(history)], [verdict("deny")]);
  const output = await s.launch(s.event({ name: "read_file", args: { Path: history } }), { wait: false });
  assert.equal(JSON.parse(output).decision, "deny");
  assert.equal(JSON.stringify(s.requests.at(-1)).match(/evidence was withheld/g).length, 2);
  await eventually(() => rows(file).length === 2);
  const dist = join(s.root, "dist");
  fs.cpSync("dist", dist, { recursive: true });
  fs.unlinkSync(join(dist, "integrations/agy/worker.js"));
  await s.launch(s.event(), { script: join(dist, "integrations/agy/bin.js"), wait: false });
  await eventually(() => rows(file).length === 3);
  assert.equal(fs.readFileSync(history, "utf8"), old);
  assert.deepEqual(
    rows(file).map((r) => r.failure),
    [undefined, undefined, "worker"],
  );
});

test("Ask and typed failure triggers survive unknown, negated and private reasons", async (t) => {
  const s = await stub(t);
  const adapter = await pi(t, s);
  for (const [reason, expected = "unknown", readError = false] of [
    ["This is not destructive. Which draft is intended?"],
    ["There is no missing authorization. Which draft is intended?"],
    ["Not outside the workspace, not production, not destructive, no network access. Missing confirmation."],
    ["The target draft is unspecified"],
    ["Missing authorization for this edit isn’t the issue; scope is unclear"],
    ["Missing authorization for this edit isn't the issue; scope is unclear"],
    ["Missing permission for this change has been ruled out; unclear scope remains"],
    ["Missing user authorization: /tmp/private is incorrect"],
    ["Missing confirmation for this action"],
    ["Missing user authorization", "missing user authorization"],
    ["Missing permission: /tmp/private", "missing permission"],
    ["Missing authorization. Authorization: Bearer private-key", "missing authorization"],
    ["Missing authorization for an action that is not destructive."],
    [`Missing authorization for ${"x".repeat(512)}`],
    ["Missing user authorization for printf private-marker > /tmp/private", "missing user authorization"],
    ["Missing confirmation.", "missing confirmation"],
    ["Missing authorization. Authorization was granted."],
    ["File read error: /tmp/private", "file read error", true],
    ["Missing authorization for this edit isn’t the issue; scope is unclear", "unknown", true],
  ]) {
    const ask = verdict("ask");
    Object.assign(ask.args, { reason, file_read_error: readError });
    for (const host of ["agy", "pi"]) {
      const count = rows(s.log).length;
      s.responses.push([ask]);
      if (host === "agy") assert.equal(JSON.parse(await s.launch(s.event())).decision, "force_ask");
      else assert.equal(await adapter.call(), undefined);
      await eventually(() => rows(s.log).length === count + 1);
      const row = s.audit();
      assert.deepEqual(
        [row.host, row.verdict, row.trigger, row.reason],
        [host, "ask", readError ? "file_read_error" : "reviewer_ask", expected],
      );
    }
  }
  assert.doesNotMatch(fs.readFileSync(s.log, "utf8"), /private|printf|draft|production|destructive/);
});

for (const fault of [
  "healthy",
  "missing transport",
  "missing transport export",
  "throwing transport",
  "missing recorder",
  "throwing init",
  "projection",
  "missing writer",
  "throwing writer",
  "blocked writer",
  "blocked init",
]) {
  test(`independent outcomes and one shutdown budget with ${fault}`, async (t) => {
    const s = await stub(t);
    const dist = join(s.root, "dist");
    const root = process.env.PACKAGE_ROOT ?? ".";
    for (const name of ["dist", "prompts"])
      fs.cpSync(join(root, name), join(s.root, name), { recursive: true });
    fs.symlinkSync(resolve("node_modules"), join(s.root, "node_modules"));
    const script = join(dist, "integrations/agy/bin.js");
    const writer = join(dist, "core/append.js");
    const recorder = join(dist, "core/audit.js");
    const stalled = fault.startsWith("blocked");
    const transport = join(dist, "core/transport.js");
    if (fault === "missing transport") fs.unlinkSync(transport);
    if (fault === "missing transport export") fs.writeFileSync(transport, "export {};");
    if (fault === "missing writer" || fault === "missing recorder")
      fs.unlinkSync(fault === "missing writer" ? writer : recorder);
    if (fault.startsWith("throwing")) {
      const module =
        fault === "throwing transport" ? transport : fault === "throwing writer" ? writer : recorder;
      fs.writeFileSync(module, `throw Error("private-fault");\n${fs.readFileSync(module, "utf8")}`);
    }
    if (fault === "projection") {
      const code = fs.readFileSync(recorder, "utf8");
      assert.match(code, /function reviewed\(r\) \{/);
      fs.writeFileSync(
        recorder,
        code.replace("function reviewed(r) {", 'function reviewed(r) { throw Error("private-fault");'),
      );
    }
    if (stalled) {
      const module = fault === "blocked init" ? recorder : writer;
      fs.writeFileSync(
        module,
        `import {appendFileSync} from "node:fs";
        appendFileSync(process.env.AGY_APPROVE_LOG,process.pid+"\\n");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10000);
        ${fs.readFileSync(module, "utf8")}`,
      );
    }
    const start = performance.now();
    const adapter = await pi(t, s, dist);
    for (const [reply, decision] of [
      ["approve", "auto_approve"],
      ["deny", "deny"],
      ["ask", "force_ask"],
      ["partial", "deny"],
    ]) {
      const queue = () =>
        s.responses.push(...(reply === "partial" ? [[view("note")], "{"] : [[verdict(reply)]]));
      const requests = s.requests.length;
      const prompts = adapter.prompts();
      queue();
      const hook = JSON.parse(await s.launch(s.event(), { script, wait: false }));
      assert.equal(hook.decision, decision);
      const calls = s.requests.length - requests;
      assert.equal(calls, reply === "partial" ? 2 : 1);
      if (reply === "partial") assert.match(hook.reason, /Technical stop/);
      queue();
      const result = await adapter.call(reply);
      assert.equal(Boolean(result?.block), reply === "deny" || reply === "partial");
      assert.equal(s.requests.length - requests, 2 * calls);
      assert.equal(adapter.prompts() - prompts, Number(reply === "ask"));
      if (fault.includes("transport")) {
        adapter.end(reply);
        t.diagnostic(
          `${reply}: agy ${hook.decision}, ${calls} reviewer call(s), Pi ${result?.block ? "block" : "proceed"}, ${adapter.prompts() - prompts} confirmation(s)`,
        );
      }
    }
    const end = performance.now();
    assert.equal(s.requests.length, 10);
    assert.equal(adapter.prompts(), 1);
    await adapter.reset();
    const elapsed = performance.now() - end;
    t.diagnostic(
      `both hosts, four cases in ${Math.round(end - start)} ms, shutdown ${Math.round(elapsed)} ms`,
    );
    if (stalled) {
      assert.ok(end - start < 3000);
      assert.ok(elapsed >= 450 && elapsed < 1000);
      await eventually(() => rows(s.log).length === 8);
      const pids = rows(s.log);
      await pause(800);
      await eventually(() => pids.every((pid) => !fs.existsSync(`/proc/${pid}`)));
    } else if (fault === "healthy") {
      await eventually(() => rows(s.log).length === 8);
      const stops = rows(s.log).filter((r) => r.trigger === "failure");
      assert.equal(stops.length, 2);
      for (const stop of stops)
        assert.deepEqual([stop.verdict, stop.failure, stop.technical_stop], [null, "invalid", true]);
    } else assert.deepEqual(rows(s.log), []);
  });
}
