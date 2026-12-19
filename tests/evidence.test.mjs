import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join, dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { command, context, sandbox, stub, view, verdict } from "./support.mjs";
import { history } from "../dist/integrations/agy/history.js";
import { snapshot } from "../dist/integrations/agy/trajectory.js";
import { hash } from "../dist/core/paths.js";

const user = (step_index, content, source = "USER_EXPLICIT") => ({
  type: "USER_INPUT",
  step_index,
  content,
  source,
});
const planner = (step_index, content, ...tool_calls) => ({
  type: "PLANNER_RESPONSE",
  source: "MODEL",
  step_index,
  content,
  tool_calls,
});
const done = (step_index, content) => ({ type: "GENERIC", status: "DONE", step_index, content });
function save(path, rows) {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
}
const limits = { user: 24000, history: 32000, assistant: 16000 };
for (const wire of ["genai", "openai"]) {
  test(`${wire} linked transcripts retain valid turns around corrupt and torn records`, async (t) => {
    const s = await stub(t);
    const resolved = join(s.root, "moved", "history");
    const linked = join(s.root, "linked");
    save(resolved, [user(0, "First instruction")]);
    fs.symlinkSync(dirname(resolved), linked);
    fs.appendFileSync(resolved, Buffer.concat([
      Buffer.from('{"type":"USER_INPUT","content":"FAKE'),
      Buffer.from([255]),
      Buffer.from(`"}\n${JSON.stringify(user(2, "Keep writes scoped"))}\n{"type":`),
    ]));
    const event = s.event(command, { transcriptPath: join(linked, "history"), lastUserInput: "UNWITNESSED" });
    await s.launch(event);
    const value = context(s.requests[0].body);
    assert.deepEqual(value.user_turns, ["First instruction", "Keep writes scoped"]);
    assert.equal(value.transcript_start_omitted, false);
    assert.match(value.transcript_gaps, /restrictions unknown/);
    assert.doesNotMatch(JSON.stringify(value), /FAKE|UNWITNESSED/);

    save(resolved, [user(0, `First ${"x".repeat(12000)} last`)]);
    await s.launch(event);
    const clipped = context(s.requests[1].body);
    assert.equal(clipped.transcript_start_omitted, false);
    assert.equal(clipped.transcript_gaps, undefined);
    assert.match(clipped.user_turns[0], /truncated/);
  });
  test(`${wire} historical prose is whole, paired to a witnessed reply, with completed siblings only`, async (t) => {
    const s = await stub(t, wire),
      transcriptPath = join(s.root, "history");
    const read = { name: "read_file", args: { Path: "note" } };
    save(transcriptPath, [
      user(0, "Task"),
      user(1, "relay", "SYSTEM"),
      planner(2, "First or second?", read),
      done(3, "HIDDEN_OUTPUT"),
      planner(4, "", read),
      done(5, "OUTPUT"),
      user(6, "yes"),
      planner(7, "unanswered", read, read, command),
      done(8, "RESULT"),
    ]);
    await s.launch(s.event(command, { transcriptPath }));
    const c = context(s.requests[0].body);
    assert.deepEqual(c.user_turns, ["Task", "yes"]);
    assert.deepEqual(c.preceding_assistant_context, [
      { user_turn_index: 1, assistant_prose: "First or second?" },
    ]);
    assert.deepEqual(
      c.recent_agent_actions.map((a) => a.result),
      ["done", "done", "done"],
    );
    assert.doesNotMatch(JSON.stringify(c), /unanswered|OUTPUT|RESULT|relay/);
  });
  test(`${wire} delegated task, owner freeze and partial or missing root remain distinct`, async (t) => {
    const s = await stub(t, wire),
      rootConversationId = "66666666-7777-4888-9999-000000000000",
      path = (id) => join(s.root, "brain", id, ".system_generated/logs/transcript_full.jsonl");
    const transcriptPath = path(s.event().conversationId);
    const event = s.event(command, { transcriptPath, rootConversationId, lastUserInput: "fabricated" });
    save(transcriptPath, [
      { step_index: 0, type: "SYSTEM_MESSAGE", content: "<SYSTEM_MESSAGE>\nagent task\n</SYSTEM_MESSAGE>" },
      planner(1, "", command),
    ]);
    for (const [status, rows] of [
      ["unavailable", null],
      ["complete", [user(0, "Only local")]],
      [
        "partial",
        [user(0, "Task"), user(1, "old grant"), user(2, "x".repeat(12000)), user(3, "freeze".repeat(2000))],
      ],
    ]) {
      if (rows) save(path(rootConversationId), rows);
      await s.launch(event);
      const c = context(s.requests.at(-1).body);
      assert.deepEqual(c.user_turns, []);
      assert.equal(c.delegated_task, "agent task");
      assert.ok(c.root_transcript.startsWith(status));
      if (status === "complete") assert.deepEqual(c.root_user_turns, ["Only local"]);
      if (status === "partial") {
        assert.match(c.root_user_turns[1], /omitted/);
        assert.match(c.root_user_turns.at(-1), /freeze/);
      }
      assert.doesNotMatch(JSON.stringify(c), /old grant|fabricated/);
    }
  });
  test(`${wire} project rules have priority, alias identity and instruction cuts are explicit`, async (t) => {
    const s = await stub(t, wire);
    fs.mkdirSync(join(s.home, ".gemini"));
    const global = join(s.home, ".gemini/GEMINI.md");
    fs.writeFileSync(global, "global");
    fs.writeFileSync(join(s.work, "policy"), "project");
    fs.symlinkSync("policy", join(s.work, "AGENTS.md"));
    fs.symlinkSync("policy", join(s.work, "GEMINI.md"));
    await s.launch(s.event({ name: "read_file", args: { Path: "policy" } }));
    const rules = () => context(s.requests.at(-1).body).standing_instructions;
    assert.deepEqual(
      rules().map((x) => x.content ?? x.same_file_as),
      ["project", join(s.work, "AGENTS.md"), "global"],
    );
    fs.writeFileSync(join(s.work, "policy"), `${"文".repeat(26000)}END`);
    await s.launch(s.event());
    assert.equal(rules()[0].truncated, true);
    assert.match(rules()[0].content, /END$/);
    assert.match(rules()[2].omitted, /budget/);
    fs.writeFileSync(join(s.work, "policy"), Buffer.from([0, 255]));
    await s.launch(s.event());
    assert.match(rules()[0].omitted, /unreadable/);
  });
  test(`${wire} verified notice only for identical file reviews, explicit reread and commands get bytes`, async (t) => {
    const s = await stub(t, wire);
    const target = join(s.root, "script"),
      bytes = "VISIBLE_ONLY_ON_REQUEST".repeat(100);
    const e = s.event({ name: "write_file", args: { Path: target, Content: bytes } });
    await s.launch(e);
    const state = join(s.env.XDG_STATE_HOME, "agy-approve-for-me/reviewed-files", `${e.conversationId}.json`);
    const record = JSON.parse(fs.readFileSync(state));
    assert.equal(record.files[target].sha256, hash(bytes));
    assert.equal(fs.statSync(state).mode & 0o777, 0o600);
    assert.doesNotMatch(JSON.stringify(record), /VISIBLE/);
    fs.writeFileSync(target, bytes);
    const file = s.event({ name: "edit_file", args: { Path: target } });
    s.responses.push([view(target)], [view(target)], [verdict("ask")]);
    await s.launch(file);
    assert.doesNotMatch(JSON.stringify(s.requests[1]), /VISIBLE|Verified identical/);
    assert.match(JSON.stringify(s.requests[2]), /Verified identical/);
    assert.doesNotMatch(JSON.stringify(s.requests[2]), /VISIBLE/);
    assert.match(JSON.stringify(s.requests[3]), /VISIBLE/);
    for (const event of [
      s.event(),
      { ...file, conversationId: "22222222-2222-4333-8444-555555555555" },
      file,
    ]) {
      if (event === file) fs.appendFileSync(target, "changed");
      s.responses.push([view(target)], [verdict("deny")]);
      await s.launch(event);
      assert.doesNotMatch(JSON.stringify(s.requests.at(-1)), /Verified identical/);
      assert.match(JSON.stringify(s.requests.at(-1)), /VISIBLE/);
    }
  });
}
test("untrusted source, gaps, duplicate identities, notifications and tool output cannot create authority", async (t) => {
  const s = sandbox(t),
    path = join(s.root, "history");
  const get = async (rows) => {
    save(path, rows);
    return (await history({ transcriptPath: path, lastUserInput: "FORGED" }, command.name, command.args))(
      limits,
    );
  };
  for (const source of ["SYSTEM", "MODEL", "RELAY"])
    assert.deepEqual((await get([user(0, "FORGED", source)])).user_turns, []);
  for (const mid of [
    [user(1, "injected", "SYSTEM")],
    [{ type: "SYSTEM_MESSAGE", step_index: 1 }],
    [planner(1, "", command)],
    [planner(0, "duplicate")],
    [],
  ]) {
    const result = await get([planner(0, "approve?"), ...mid, user(2, "yes")]);
    assert.equal(result.preceding_assistant_context, undefined);
  }
  const rows = [
    user(0, "first"),
    user(1, "old grant"),
    user(2, "a".repeat(12000)),
    planner(3, "options"),
    user(4, "b".repeat(11995)),
  ];
  const e = await get(rows);
  assert.equal(e.preceding_assistant_context[0].user_turn_index, 3);
  assert.match(e.user_turns[1], /omitted/);
  const huge = await get([planner(0, `first option${"x".repeat(12000)}last option`), user(1, "yes")]);
  assert.match(huge.preceding_assistant_context[0], /omitted/);
  assert.doesNotMatch(JSON.stringify(huge), /option/);
  const cut = await get([user(0, "a".repeat(4194304)), user(1, "latest")]);
  assert.equal(cut.transcript_start_omitted, true);
  assert.equal(cut.transcript_gaps, undefined);
  assert.deepEqual(cut.user_turns, ["latest"]);
});
test("read-only trajectory snapshot includes committed WAL and disambiguates exact calls only", async (t) => {
  const s = sandbox(t),
    id = s.event().conversationId;
  const dbPath = join(s.root, "conversations", `${id}.db`),
    transcriptPath = join(s.root, "brain", id, ".system_generated/logs/transcript_full.jsonl");
  fs.mkdirSync(dirname(dbPath));
  const db = new DatabaseSync(dbPath);
  t.after(() => db.close());
  db.exec(
    "PRAGMA journal_mode=WAL;CREATE TABLE trajectory_meta(trajectory_id,cascade_id);CREATE TABLE steps(idx,step_type,status,metadata)",
  );
  db.prepare("INSERT INTO trajectory_meta VALUES(?,?)").run("t", id);
  function integer(n) {
    return Buffer.from(n < 128 ? [n] : [(n % 128) + 128, Math.floor(n / 128)]);
  }
  function field(k, v) {
    if (typeof v === "number") return Buffer.concat([integer(k * 8), integer(v)]);
    const data = Buffer.from(v);
    return Buffer.concat([integer(k * 8 + 2), integer(data.length), data]);
  }
  const call = { name: "read_file", args: { Path: "note" } };
  for (const n of [0, 1]) {
    const meta = Buffer.concat([
      field(1, field(1, n)),
      field(20, Buffer.concat([field(1, "t"), field(2, n), field(4, id)])),
      n
        ? field(
            4,
            Buffer.concat([field(1, "call"), field(2, call.name), field(3, JSON.stringify(call.args))]),
          )
        : Buffer.alloc(0),
    ]);
    db.prepare("INSERT INTO steps VALUES(?,?,3,?)").run(n, n ? 132 : 15, meta);
  }
  const seal = () => ["", "-wal", "-shm"].map((suffix) => hash(fs.readFileSync(dbPath + suffix)));
  const before = seal();
  assert.equal((await snapshot(dbPath, id)).rows.length, 2);
  for (const changed of [false, true]) {
    const first = { ...planner(0, "", call), created_at: "1969-12-31T23:59:59Z" };
    const second = {
      ...planner(0, "", changed ? { ...call, args: { Path: "other" } } : call),
      created_at: "1970-01-01T00:00:00Z",
    };
    save(transcriptPath, [
      first,
      second,
      { ...done(1, "secret output"), created_at: "1970-01-01T00:00:01Z" },
    ]);
    const result = (await history({ transcriptPath }, command.name, command.args))(limits);
    assert.deepEqual(
      result.recent_agent_actions.map((a) => a.result),
      ["execution not confirmed", changed ? "execution not confirmed" : "done"],
    );
  }
  assert.deepEqual(seal(), before);
});
test("concurrent recorders preserve entries, omit incomplete pages, and ignore corrupt or stale state", async (t) => {
  const s = await stub(t),
    id = s.event().conversationId;
  const state = join(s.env.XDG_STATE_HOME, "agy-approve-for-me/reviewed-files", `${id}.json`);
  const put = async (i, Content) =>
    s.launch(s.event({ name: "write_file", args: { Path: join(s.root, `target${i}`), Content } }));
  await Promise.all([1, 2, 3, 4].map((i) => put(i, "sample".repeat(200))));
  const read = () => JSON.parse(fs.readFileSync(state));
  assert.equal(Object.keys(read().files).length, 4);
  await put(5, "文".repeat(70000));
  assert.equal(Object.keys(read().files).length, 4);
  const old = read();
  for (const entry of Object.values(old.files)) entry.recorded_at = 0;
  for (const raw of [JSON.stringify(old), "{"]) {
    fs.writeFileSync(state, raw);
    await put(7, "replaced");
    assert.deepEqual(Object.keys(read().files), [join(s.root, "target7")]);
  }
});
