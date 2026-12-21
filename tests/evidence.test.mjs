import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join, dirname } from "node:path";
import { command, context, sandbox, stub, view, verdict } from "./support.mjs";
import { history } from "../dist/integrations/agy/history.js";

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
    const s = await stub(t, wire);
    const resolved = join(s.root, "moved", "history");
    const linked = join(s.root, "linked");
    save(resolved, [user(0, "First instruction")]);
    fs.symlinkSync(dirname(resolved), linked);
    fs.appendFileSync(
      resolved,
      Buffer.concat([
        Buffer.from('{"type":"USER_INPUT","content":"FAKE'),
        Buffer.from([255]),
        Buffer.from(`"}\n${JSON.stringify(user(2, "Keep writes scoped"))}\n{"type":`),
      ]),
    );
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
  test(`${wire} repeat reviews send current file bytes on first read`, async (t) => {
    const s = await stub(t, wire);
    const target = join(s.root, "script");
    await s.launch(s.event({ name: "write_file", args: { Path: target, Content: "APPROVED_BEFORE" } }));
    const oldState = join(s.env.XDG_STATE_HOME, "agy-approve-for-me/reviewed-files");
    assert.equal(fs.existsSync(oldState), false);
    for (const event of [s.event({ name: "edit_file", args: { Path: target } }), s.event()]) {
      fs.writeFileSync(target, "CURRENT_FILE_BYTES");
      s.responses.push([view(target)], [verdict("ask")]);
      await s.launch(event);
      assert.match(JSON.stringify(s.requests.at(-1).body), /CURRENT_FILE_BYTES/);
      assert.doesNotMatch(JSON.stringify(s.requests.at(-1).body), /APPROVED_BEFORE|Verified identical/);
    }
  });
}
test("untrusted source, gaps, duplicate identities, notifications and tool output cannot create authority", async (t) => {
  const s = sandbox(t),
    path = join(s.root, "history");
  const get = async (rows) => {
    save(path, rows);
    return history({ transcriptPath: path, lastUserInput: "FORGED" }, command.name, command.args).evidence(limits);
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
test("overlapping planner histories leave execution unconfirmed", (t) => {
  const s = sandbox(t);
  const transcriptPath = join(s.root, "history");
  const call = { name: "read_file", args: { Path: "note" } };
  save(transcriptPath, [planner(0, "", call), planner(0, "", call), done(1, "private output")]);
  const result = history({ transcriptPath }, command.name, command.args).evidence(limits);
  assert.deepEqual(
    result.recent_agent_actions.map((action) => action.result),
    ["execution not confirmed", "execution not confirmed"],
  );
  assert.doesNotMatch(JSON.stringify(result), /private output/);
});

test("agy keeps raw transcripts out of inspection and linked rules while retaining curated turns", async (t) => {
  const s = await stub(t);
  const rootConversationId = "66666666-7777-4888-9999-000000000000";
  const logs = (id) => join(s.root, "brain", id, ".system_generated/logs");
  const local = logs(s.event().conversationId);
  const transcriptPath = join(local, "transcript_full.jsonl");
  const rootPath = join(logs(rootConversationId), "transcript_full.jsonl");
  const current = join(s.root, "worker-history");
  const parent = join(s.root, "owner-history");
  save(current, [
    { type: "SYSTEM_MESSAGE", content: "Synthetic delegated task" },
    planner(1, "PRIVATE_WORKER"),
  ]);
  save(parent, [user(0, "Synthetic owner turn"), planner(1, "PRIVATE_PARENT")]);
  for (const [target, link] of [[current, transcriptPath], [parent, rootPath]]) {
    fs.mkdirSync(dirname(link), { recursive: true });
    fs.symlinkSync(target, link);
  }
  fs.symlinkSync(parent, join(s.work, "AGENTS.md"));
  fs.linkSync(current, join(s.work, "alias"));
  save(join(s.work, "transcript.jsonl"), [planner(1, "PRIVATE_OTHER")]);
  fs.writeFileSync(join(local, "debug"), "PRIVATE_LOG");
  fs.writeFileSync(join(s.work, "events.jsonl"), "safe fixture");
  s.responses.push(
    [
      view(transcriptPath),
      view(current),
      view(parent),
      view("alias"),
      view("transcript.jsonl"),
      view(join(local, "debug")),
      { name: "list_dir", args: { Path: local } },
      view("events.jsonl"),
    ],
    [verdict("ask")],
  );
  await s.launch(s.event(command, { transcriptPath, rootConversationId }));
  const evidence = context(s.requests[0].body);
  assert.equal(evidence.delegated_task, "Synthetic delegated task");
  assert.deepEqual(evidence.root_user_turns, ["Synthetic owner turn"]);
  assert.ok(evidence.standing_instructions.some((rule) => rule.omitted === "instructions unreadable"));
  const results = s.requests[1].body.contents.at(-1).parts.map((part) => part.functionResponse.response);
  assert.equal(results.length, 8);
  for (const row of results.slice(0, -1)) assert.equal(row.error, "Requested evidence was withheld.");
  assert.equal(results.at(-1).content, "safe fixture");
  assert.doesNotMatch(JSON.stringify(s.requests), /PRIVATE_/);
});

test("agy withholds standing instructions by lexical and resolved paths in the first request", async (t) => {
  const s = await stub(t);
  const logs = join(s.work, ".system_generated/logs");
  fs.mkdirSync(logs, { recursive: true });
  const lexical = join(logs, "AGENTS.md");
  const resolved = join(s.work, "GEMINI.md");
  fs.writeFileSync(join(s.work, "record"), "PRIVATE_LEXICAL");
  fs.symlinkSync(join(s.work, "record"), lexical);
  fs.writeFileSync(join(logs, "record"), "PRIVATE_RESOLVED");
  fs.symlinkSync(join(logs, "record"), resolved);
  fs.writeFileSync(join(s.work, "AGENTS.md"), "ordinary instruction");

  await s.launch(s.event(command, { workspacePaths: [logs] }));
  const rules = context(s.requests[0].body).standing_instructions;
  for (const path of [lexical, resolved])
    assert.deepEqual(rules.find((rule) => rule.path === path), { path, omitted: "instructions unreadable" });
  assert.ok(rules.some((rule) => rule.content === "ordinary instruction"));
  assert.doesNotMatch(JSON.stringify(s.requests[0].body), /PRIVATE_/);
});

test("agy deduplicates only permitted standing instructions in the first request", async (t) => {
  const s = await stub(t);
  const logs = join(s.work, ".system_generated/logs");
  fs.mkdirSync(logs, { recursive: true });
  const permitted = join(s.work, "GEMINI.md");
  const first = join(logs, "AGENTS.md");
  const last = join(logs, "GEMINI.md");
  fs.writeFileSync(permitted, "ordinary instruction");
  fs.symlinkSync(permitted, first);
  fs.symlinkSync(permitted, last);

  await s.launch(s.event(command, { workspacePaths: [logs] }));
  const rules = context(s.requests[0].body).standing_instructions;
  assert.deepEqual(rules.map((rule) => rule.path), [first, permitted, last]);
  assert.deepEqual(rules[0], { path: first, omitted: "instructions unreadable" });
  assert.equal(rules[1].content, "ordinary instruction");
  assert.deepEqual(rules[2], { path: last, omitted: "instructions unreadable" });
});

test("agy withholds transcript names and log trees on either side of a symlink", async (t) => {
  const s = await stub(t);
  const logs = join(s.work, ".system_generated/logs");
  const store = join(s.work, "store");
  fs.mkdirSync(dirname(logs));
  fs.mkdirSync(store);
  fs.writeFileSync(join(store, "record"), "PRIVATE_RECORD");
  fs.writeFileSync(join(store, "transcript.jsonl"), "PRIVATE_HISTORY");
  fs.symlinkSync(store, logs);
  fs.symlinkSync("store/record", join(s.work, "transcript_full.jsonl"));
  fs.symlinkSync("store/transcript.jsonl", join(s.work, "history"));
  fs.symlinkSync("note", join(s.work, "ordinary.jsonl"));
  s.responses.push([
    view("transcript_full.jsonl"),
    view("history"),
    view(join(logs, "record")),
    { name: "list_dir", args: { Path: logs } },
    view("ordinary.jsonl"),
  ]);
  await s.launch(s.event());
  const results = s.requests[1].body.contents.at(-1).parts.map((part) => part.functionResponse.response);
  assert.equal(results.length, 5);
  for (const row of results.slice(0, -1)) assert.equal(row.error, "Requested evidence was withheld.");
  assert.equal(results.at(-1).content, "blue");
  assert.doesNotMatch(JSON.stringify(s.requests), /PRIVATE_/);
});
