import { test } from "node:test";
import assert from "node:assert/strict";
import { linkSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "../dist/core/inspection.js";
import { opened, read, secret, under } from "../dist/core/paths.js";
import { sandbox, stub, verdict, view } from "./support.mjs";

test("native paths support bounded inspection, CLI configuration and a complete loopback review", async (t) => {
  const s = await stub(t, "openai-responses");
  assert.match(await s.launch("", { args: ["--check-config", "agy"] }), /No request sent/);
  assert.equal(s.requests.length, 0);
  const name = "review file.txt";
  writeFileSync(join(s.work, name), "first\r\nsecond");
  assert.equal(read(join(s.work, name), 3).data.toString(), "fir");
  s.responses.push([view(name)], [verdict("deny")]);
  assert.equal(JSON.parse(await s.launch(s.event())).decision, "deny");
  const output = s.requests[1].body.input.at(-1);
  assert.equal(JSON.parse(output.output).content, "first\r\nsecond");
  assert.equal(JSON.parse(output.output).path, join(s.work, name));
  assert.equal(JSON.parse(await s.launch(s.event())).decision, "auto_approve");
  if (process.platform !== "linux")
    assert.ok(!s.requests[0].body.tools.some((tool) => tool.name === "list_dir"));
});

test("native reads reject directory aliases, credential names and replacement during an open read", (t) => {
  const s = sandbox(t);
  const outside = join(s.root, "work-other");
  mkdirSync(outside);
  writeFileSync(join(outside, "note"), "withheld");
  const alias = join(s.work, "alias");
  symlinkSync(outside, alias, process.platform === "win32" ? "junction" : "dir");
  assert.equal(under(outside, s.work), false);
  assert.equal(under(join(s.work, "note"), s.work), true);
  assert.ok(secret(join(s.work, ".SSH", "config")));
  assert.throws(() => read(join(alias, "note"), 100));
  assert.throws(() => read(s.work, 100));
  const original = join(s.work, "note");
  let replaced = false;
  assert.throws(() =>
    opened(original, false, () => {
      renameSync(original, join(s.work, "previous"));
      writeFileSync(original, "replacement");
      replaced = true;
    }),
  );
  assert.equal(replaced, true);
  if (process.platform !== "linux") {
    const inspectFile = (name) => inspect({}, s.work, new Map(), view(name));
    const upper = join(s.work, ".ENV");
    writeFileSync(upper, "private");
    assert.throws(() => inspectFile(upper));
    linkSync(original, join(s.work, "hard"));
    for (const name of [original, join(alias, "note"), join(outside, "note"), "../work-other/note"])
      assert.throws(() => inspectFile(name));
    assert.throws(() => inspect({}, s.work, new Map(), { name: "list_dir", args: { Path: "." } }));
    if (process.platform === "win32")
      for (const name of ["NUL.txt", "C:note", "note:stream", "note.", "NOTE~1", "\\\\host\\share\\file"])
        assert.throws(() => inspectFile(name));
  }
});
