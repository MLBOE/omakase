import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { inspect, page } from "../dist/core/inspection.js";
import { opened, paths, read, hash } from "../dist/core/paths.js";
import { sandbox, stub, view, verdict, context } from "./support.mjs";
test("descriptor and pathname must still agree after a rename or parent swap", (t) => {
  const { work, root } = sandbox(t);
  const dir = join(work, "dir"),
    file = join(dir, "note"),
    moved = join(root, "away");
  fs.mkdirSync(dir);
  fs.writeFileSync(file, "visible");
  for (const isDir of [true, false]) {
    const target = isDir ? dir : file;
    assert.throws(() =>
      opened(target, isDir, () => {
        fs.renameSync(dir, moved);
        fs.symlinkSync(moved, dir);
      }),
    );
    fs.unlinkSync(dir);
    fs.renameSync(moved, dir);
  }
  opened(file, false, () => fs.appendFileSync(file, "x"));
  fs.linkSync(file, join(work, "alias"));
  assert.equal(read(join(work, "alias"), 64).data.toString(), "visiblex");
  fs.symlinkSync(dir, join(root, "linked"));
  assert.throws(() => read(join(root, "linked/note"), 64));
  assert.equal(paths(work, `${join(root, "linked")}/../note`).real, join(work, "note"));
  assert.throws(() => read("/", 64));
});
test("a readable regular file can be inspected through a searchable-only ancestor", (t) => {
  const { work } = sandbox(t);
  const dir = join(work, "searchable");
  const file = join(dir, "note");
  fs.mkdirSync(dir);
  fs.writeFileSync(file, "visible");
  fs.chmodSync(dir, 0o100);
  try {
    if (process.getuid() !== 0) assert.throws(() => fs.readdirSync(dir), { code: "EACCES" });
    assert.equal(read(file, 64).data.toString(), "visible");
  } finally {
    fs.chmodSync(dir, 0o700);
  }
});
test("ordinary reads and confined writes use distinct roots and protect all aliases", async (t) => {
  const s = await stub(t),
    outside = join(s.root, "work-other");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, join(s.work, "external"));
  fs.symlinkSync(".env", join(s.work, "settings"));
  fs.linkSync(join(s.work, "note"), join(s.work, "hard"));
  const call = async (name, Path, extra = {}) => {
    await s.launch(s.event({ name, args: { Path } }, extra));
    return s.audit().path;
  };
  assert.equal(await call("read_file", join(outside, "item")), "file_fast");
  for (const name of [
    "write_file",
    "edit_file",
    "write_to_file",
    "create_file",
    "replace_file_content",
    "multi_replace_file_content",
  ]) {
    assert.equal(await call(name, "notes.md"), "file_fast");
    assert.equal(await call(name, "external/item"), "model");
  }
  for (const file of [
    ".git/hooks/a",
    "hooks.json",
    ".vscode/launch.json",
    "_agents/rule",
    "AGENTS.md",
    ".gemini/skills/a",
    "tokens/key",
    "settings",
    "hard",
    "github_token.json",
    s.cfg,
  ]) {
    assert.equal(await call("read_file", file), "model", file);
  }
  assert.equal(await call("read_file", "token-usage-audit.md"), "file_fast");
  for (const root of ["/", s.home, join(s.home, ".hidden")])
    assert.equal(await call("write_file", join(s.home, ".hidden/x"), { workspacePaths: [root] }), "model");
  assert.equal(
    await call("write_file", join(s.home, ".hidden/x"), { artifactDirectoryPath: join(s.home, ".hidden") }),
    "file_fast",
  );
});
test("bounded reads reject special files, direct and linked credentials, binary and invalid text", async (t) => {
  const s = await stub(t);
  for (const [p, data] of [
    [".env", "PRIVATE"],
    ["binary", "PRIVATE\0"],
    ["invalid", Buffer.from([255])],
  ])
    fs.writeFileSync(join(s.work, p), data);
  fs.symlinkSync(".env", join(s.work, "link"));
  fs.linkSync(join(s.work, "note"), join(s.work, "hard"));
  execFileSync("/usr/bin/mkfifo", [join(s.work, "pipe")]);
  s.responses.push([".env", "link", "hard", "pipe", "binary", "invalid", ".", "missing"].map(view), [
    verdict("ask"),
  ]);
  await s.launch(s.event());
  const data = s.requests[1].body.contents.at(-1).parts;
  assert.equal(data.length, 8);
  assert.equal(data[2].functionResponse.response.content, "blue");
  assert.deepEqual(
    data.map((p) => p.functionResponse.response.error),
    [
      "Requested evidence was withheld.",
      "Requested evidence was withheld.",
      undefined,
      "Requested path is not a regular file.",
      "Requested file is not UTF-8 text.",
      "Requested file is not UTF-8 text.",
      "Requested path is not a regular file.",
      "Requested evidence was not found.",
    ],
  );
  assert.doesNotMatch(JSON.stringify(s.requests), /PRIVATE/);
  assert.ok(s.audit().inspectionBytes > 0);
});
test("mixed directory and file results count, truncate and preserve the short sibling", async (t) => {
  const s = await stub(t);
  for (let i = 0; i < 210; i++) fs.writeFileSync(join(s.work, `file${i}`), "x");
  fs.writeFileSync(join(s.work, "long"), "文".repeat(80000));
  s.responses.push(
    [view("long"), { name: "list_dir", args: { Path: "." } }, view("note"), view("long")],
    [verdict()],
  );
  await s.launch(s.event());
  const rows = s.requests[1].body.contents.at(-1).parts.map((p) => p.functionResponse.response);
  assert.equal(rows[1].entries.length, 200);
  assert.ok(rows[1].truncated);
  assert.equal(rows[2].content, "blue");
  assert.equal(rows[0].next_char, Array.from(rows[0].content).length + 1);
  assert.ok(rows[3].truncated);
  const sum = rows.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r)), 0);
  assert.ok(sum <= 131072);
  assert.equal(s.audit().inspectionBytes, sum);
});
test("nested proposed text preserves CRLF, astral characters, offsets and exact digest", () => {
  const text = `😀\r\n猫\n\u2028${"📎".repeat(4096)}END`;
  for (const limit of [1, 2, 3, 4, 6, 14]) {
    const { shown, proposed } = page({ edits: [{ "a/b": text }] }, limit);
    const head = shown.edits[0]["a/b"];
    let result = head.inline_head,
      args = { Path: head.view_path, ...head.continue_at };
    while (result !== text) {
      const chunk = inspect({}, "/", proposed, { name: "view_file", args })(1024);
      assert.ok(chunk.result.content);
      assert.equal(chunk.result.sha256, hash(text));
      result += chunk.result.content;
      assert.ok(text.startsWith(result));
      args = { Path: head.view_path, StartLine: chunk.result.next_line, StartChar: chunk.result.next_char };
    }
  }
});
for (const wire of ["genai", "openai", "openai-responses"])
  test(`${wire} bounded CJK request and retry lose inspection before running out of bytes`, async (t) => {
    const s = await stub(t, wire);
    fs.writeFileSync(join(s.work, "AGENTS.md"), "字".repeat(24000));
    const event = s.event(
      { name: "run_command", args: { CommandLine: "文".repeat(41000), BypassSandbox: true } },
      { lastUserInput: "語".repeat(12000) },
    );
    s.responses.push(503, [verdict()]);
    assert.equal(JSON.parse(await s.launch(event)).decision, "auto_approve");
    const [first, second] = s.requests;
    assert.ok(context(first.body).context_reduced_to_fit_request);
    assert.ok(
      first.size <= 196608 && second.size <= 196608 && s.audit().requestBytes === first.size + second.size,
    );
    assert.match(JSON.stringify(first.body.tools), /view_file/);
    assert.doesNotMatch(JSON.stringify(second.body.tools), /view_file/);
  });

test("ordinary source paths with credential words still preserve sensitive aliases and file formats", async (t) => {
  const s = await stub(t);
  const sourcePaths = ["src/lexer/token.ts", "src/tokens/colors.ts", "app/views/passwords/new.html.erb"];
  const secretPaths = [".env", "tls.pem", "tls.key", "credentials.json"];
  for (const name of sourcePaths) {
    fs.mkdirSync(join(s.work, name, ".."), { recursive: true });
    fs.writeFileSync(join(s.work, name), "SOURCE_FIXTURE");
  }
  for (const name of secretPaths) fs.writeFileSync(join(s.work, name), "PRIVATE_FIXTURE");
  fs.symlinkSync("../../.env", join(s.work, "src/lexer/credentials.ts"));
  s.responses.push([...sourcePaths, ...secretPaths, "src/lexer/credentials.ts"].map(view), [verdict("ask")]);
  await s.launch(s.event());
  const results = s.requests[1].body.contents.at(-1).parts.map((p) => p.functionResponse.response);
  assert.equal(results.length, 8);
  for (const row of results.slice(0, 3)) assert.equal(row.content, "SOURCE_FIXTURE");
  for (const row of results.slice(3)) assert.equal(row.error, "Requested evidence was withheld.");
  assert.doesNotMatch(JSON.stringify(results), /PRIVATE_FIXTURE/);
});
