import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import assert from "node:assert/strict";
export const fixture = (name) =>
  JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url)));
export const hook = resolve(process.env.PACKAGE_ROOT ?? ".", "dist/integrations/agy/bin.js");
export const piFixture = resolve("tests/pi.fixture.mjs");
export const command = { name: "run_command", args: { BypassSandbox: true, CommandLine: "printf green" } };
export const verdict = (decision = "approve") => ({
  name: "submit_verdict",
  args: { decision, reason: "synthetic", file_read_error: false },
});
export const view = (Path) => ({ name: "view_file", args: { Path } });
export const context = (body) =>
  JSON.parse(body.messages?.[1].content ?? body.input?.[0].content ?? body.contents[0].parts[0].text);
export function envelope(wire, calls, turn = 1) {
  if (wire === "openai-responses")
    return {
      status: "completed",
      output: calls.map(({ name, args }, i) => ({
        type: "function_call",
        status: "completed",
        id: `fc_${turn}_${i}`,
        call_id: `call_${turn}_${i}`,
        name,
        arguments: JSON.stringify(args),
      })),
    };
  if (wire === "openai")
    return {
      choices: [
        {
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: null,
            tool_calls: calls.map(({ name, args }, i) => ({
              id: `call${i}`,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            })),
          },
        },
      ],
    };
  return {
    candidates: [
      {
        finishReason: "STOP",
        content: {
          role: "model",
          parts: calls.map((functionCall) => ({ functionCall, thoughtSignature: "synthetic" })),
        },
      },
    ],
  };
}
export async function eventually(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await pause(15);
  }
  assert.fail("Timed out waiting for audit evidence");
}

export function sandbox(t) {
  const root = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), "omakase-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = join(root, "work"),
    home = join(root, "home"),
    cfg = join(root, "config.json"),
    log = join(root, "audit");
  fs.mkdirSync(work);
  fs.mkdirSync(home);
  fs.writeFileSync(join(work, "note"), "blue");
  const env = {
    HOME: home,
    USERPROFILE: home,
    SystemRoot: process.env.SystemRoot,
    PATH: process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin",
    XDG_STATE_HOME: join(root, "state"),
    TMPDIR: root,
    AGY_APPROVE_LOG: log,
    OMAKASE_CONFIG: cfg,
    FIXTURE: "synthetic",
  };
  async function launch(input, options = {}) {
    const target = options.env?.OMAKASE_LOG || options.env?.AGY_APPROVE_LOG || env.AGY_APPROVE_LOG;
    const size = () => fs.statSync(target, { throwIfNoEntry: false })?.size ?? 0;
    const wait =
      process.platform === "linux" && options.wait !== false && !options.args && options.script !== piFixture;
    const before = wait && size();
    const job = promisify(execFile)(process.execPath, [options.script ?? hook, ...(options.args ?? [])], {
      cwd: work,
      env: { ...env, ...options.env },
      timeout: 52000,
    });
    job.child.stdin.on("error", () => {});
    job.child.stdin.end(typeof input === "string" || Buffer.isBuffer(input) ? input : JSON.stringify(input));
    const { stdout, stderr } = await job;
    assert.equal(stderr, "");
    if (wait) await eventually(() => size() > before);
    return stdout;
  }
  const event = (toolCall = command, extra = {}) => ({
    cwd: work,
    workspacePaths: [work],
    toolCall,
    conversationId: "11111111-2222-4333-8444-555555555555",
    lastUserInput: "Print green.",
    ...extra,
  });
  const audit = () => JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").at(-1));
  return { root, work, home, cfg, log, env, launch, event, audit };
}
export async function stub(t, wire = "genai", preset = "default") {
  const s = sandbox(t);
  const requests = [],
    responses = [];
  const server = createServer(async (req, res) => {
    req.setEncoding("utf8");
    let text = "";
    for await (const c of req) text += c;
    const body = JSON.parse(text);
    requests.push({ body, path: req.url, headers: req.headers, size: Buffer.byteLength(text) });
    let reply = responses.shift() ?? [verdict()];
    if (typeof reply === "function") reply = await reply(body, req, res);
    if (typeof reply === "number") {
      res.writeHead(reply, { location: "/unexpected" });
      res.end("{}");
      return;
    }
    if (Array.isArray(reply)) reply = envelope(wire, reply, requests.length);
    res.end(typeof reply === "string" ? reply : JSON.stringify(reply));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const config = {
    provider: wire,
    endpoint: `http://127.0.0.1:${server.address().port}`,
    api_key_env: "FIXTURE",
    model: "fixture-model",
    prompt: preset,
  };
  fs.writeFileSync(s.cfg, JSON.stringify(config));
  return { ...s, server, config, requests, responses };
}
