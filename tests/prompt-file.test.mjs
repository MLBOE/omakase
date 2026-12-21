import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { prompts } from "../dist/core/config.js";
import { hash } from "../dist/core/paths.js";
import { manifest } from "../evals/runner.mjs";
import { stub, verdict } from "./support.mjs";

test("a local method replaces only the preset and resolves against the selected file", async (t) => {
  const s = await stub(t, "openai-responses");
  const dir = join(s.home, ".config/omakase");
  mkdirSync(dir, { recursive: true });
  const local = randomUUID();
  const file = join(dir, "method.md");
  const config = { ...s.config, prompt: undefined, prompt_file: "method.md" };
  writeFileSync(file, local);
  writeFileSync(join(s.work, "method.md"), "wrong-directory");
  writeFileSync(join(dir, "config.json"), JSON.stringify(s.config));
  writeFileSync(join(dir, "agy.json"), JSON.stringify(config));
  writeFileSync(
    join(dir, "pi.json"),
    JSON.stringify({
      provider: "openai-responses",
      model: "example",
      pi_provider: "fixture",
      prompt_file: file,
    }),
  );
  delete s.env.OMAKASE_CONFIG;
  for (const harness of ["agy", "pi"]) {
    const result = await s.launch("", { args: ["--check-config", harness] });
    assert.match(result, /local file.*No request sent/);
    assert.ok(!result.includes(local) && !result.includes(file));
  }
  assert.equal(s.requests.length, 0);
  s.responses.push([], [verdict("deny")]);
  assert.equal(JSON.parse(await s.launch(s.event())).decision, "deny");
  const standard = prompts("default");
  const assembled = `${local}\n${standard.system}`;
  for (const { body } of s.requests) assert.equal(body.instructions, assembled);
  assert.equal(s.requests[1].body.input.at(-1).content, standard.nudge);
  assert.equal(s.audit().policyDigest, standard.policyDigest);
  assert.equal(s.audit().promptDigest, hash(assembled));
  assert.ok(!readFileSync(s.log, "utf8").includes(local));
  await s.launch(s.event({ name: "read_file", args: { Path: file } }));
  assert.equal(s.audit().path, "model");
  writeFileSync(join(dir, "pi.json"), "{");
  await s.launch(s.event({ name: "read_file", args: { Path: "note" } }));
  assert.equal(s.audit().path, "file_fast");
  writeFileSync(join(dir, "agy.json"), JSON.stringify({ ...config, prompt_file: "missing" }));
  assert.match(await s.launch("", { args: ["--check-config"], env: { OMAKASE_CONFIG: s.cfg } }), /default/);
  assert.throws(() => manifest({ preset: { file } }, []), /bundled prompt/);
});

test("explicit local prompt errors stop before transport without echo or fallback", async (t) => {
  const s = await stub(t);
  const file = join(s.root, "sensitive-method.md");
  const config = { ...s.config, prompt: undefined, prompt_file: file };
  const checkError = async (setting) => {
    writeFileSync(s.cfg, JSON.stringify(setting));
    await assert.rejects(s.launch("", { args: ["--check-config"] }), (error) => {
      assert.match(error.stderr, /prompt_file/);
      assert.doesNotMatch(error.stderr, /sensitive|synthetic/);
      return true;
    });
    assert.equal(JSON.parse(await s.launch(s.event())).decision, "force_ask");
    assert.equal(s.audit().configCode, "prompt_file");
  };
  await checkError(config);
  for (const content of ["", "  \n", Buffer.from([255]), "sensitive\0", "x".repeat(65537)]) {
    writeFileSync(file, content);
    await checkError(config);
  }
  writeFileSync(file, "x".repeat(65536));
  assert.match(await s.launch("", { args: ["--check-config"] }), /local file/);
  await checkError({ ...config, prompt: "gpt" });
  for (const prompt_file of [null, 42, " ", s.root]) await checkError({ ...config, prompt_file });
  unlinkSync(file);
  symlinkSync(join(s.work, "note"), file);
  await checkError(config);
  assert.equal(s.requests.length, 0);
  assert.doesNotMatch(readFileSync(s.log, "utf8"), /sensitive|synthetic/);
});
