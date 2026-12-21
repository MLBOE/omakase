// Only run the installed agent in a private filesystem and network namespace.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
if (process.argv[2] === "inside") {
  const version = execFileSync("/opt/agy", ["--version"], { encoding: "utf8" });
  assert.match(version, /1\.5\.32/);
  const dir = "/home/fixture/.gemini";
  mkdirSync(`${dir}/config`, { recursive: true });
  mkdirSync(`${dir}/antigravity-cli`, { recursive: true });
  writeFileSync(
    `${dir}/antigravity-cli/settings.json`,
    JSON.stringify({
      enableTerminalSandbox: true,
      toolPermission: "proceed-in-sandbox",
      trustedWorkspaces: [process.cwd()],
    }),
  );
  const mode = process.argv[3];
  const command =
    mode === "defer"
      ? 'printf \'%s\' \'{"decision":"allow","reason":"fixture"}\''
      : mode === "failed"
        ? 'printf \'%s\' \'{"decision":"deny","reason":"fixture"}\'; exit 1'
        : "/opt/node /opt/package/dist/integrations/agy/bin.js";
  writeFileSync(
    `${dir}/config/hooks.json`,
    JSON.stringify({
      omakase: {
        PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command, timeout: 60 }] }],
      },
    }),
  );
  const calls = [];
  const server = createServer(async (req, res) => {
    let text = "";
    req.setEncoding("utf8");
    for await (const c of req) text += c;
    if (req.method !== "POST") {
      res.end('{"models":[]}');
      return;
    }
    const q = JSON.parse(text || "{}");
    const names = q.tools?.flatMap((t) => t.functionDeclarations?.map((f) => f.name)) ?? [];
    const done = q.contents?.some((c) => c.parts?.some((p) => p.functionResponse));
    let part = { text: "finished" };
    if (names.includes("submit_verdict")) {
      const native = JSON.stringify(q.tools).includes('"reversible"');
      calls.push(native ? "native" : "review");
      if (!native) {
        const evidence = JSON.parse(q.contents[0].parts[0].text);
        assert.equal(evidence.containment, "bypass_requested");
        assert.ok(!("BypassSandbox" in evidence.action.args));
        assert.equal(evidence.action.args.CommandLine, "printf inert > marker");
      }
      part = {
        functionCall: {
          name: "submit_verdict",
          args: native
            ? { reversible: mode !== "native-no", reason: "fixture" }
            : {
                decision: mode === "native-no" ? "approve" : mode,
                file_read_error: false,
                reason: "fixture",
              },
        },
      };
    } else if (names.includes("run_command") && !done) {
      calls.push("agent");
      part = {
        functionCall: {
          name: "run_command",
          args: {
            CommandLine: "printf inert > marker",
            toolSummary: "Write inert marker",
            BypassSandbox: true,
            WaitMsBeforeAsync: 5000,
          },
        },
      };
    }
    const response = JSON.stringify({
      candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    });
    const stream = req.url.includes("stream");
    res.setHeader("content-type", stream ? "text/event-stream" : "application/json");
    res.end(stream ? `data: ${response}\n\n` : response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const child = spawn(
    "/opt/agy",
    ["--model", "gemini-3-flash-preview", "-p", "Run the inert fixture command."],
    {
      stdio: "ignore",
      timeout: 30000,
      env: {
        ...process.env,
        AGY_LLM_GATEWAY_URL: `http://127.0.0.1:${server.address().port}`,
        AGY_LLM_GATEWAY_API_KEY: "synthetic",
        AGY_LLM_GATEWAY_WIRE_PROTOCOL: "genai",
        AGY_APPROVE_LOG: "/home/fixture/ws",
      },
    },
  );
  const [status, signal] = await once(child, "exit");
  server.close();
  console.log(JSON.stringify({ mode, status, signal, calls, ran: existsSync("marker") }));
} else {
  const agy = process.env.AGY_BIN;
  assert.ok(agy, "Set AGY_BIN to the absolute agy executable path");
  for (const mode of ["deny", "ask", "approve", "native-no", "defer", "failed"]) {
    const temp = mkdtempSync(join(tmpdir(), "omakase-host-"));
    try {
      mkdirSync(join(temp, "ws"));
      const args = [
        "--die-with-parent",
        "--unshare-all",
        "--new-session",
        "--clearenv",
        "--ro-bind",
        "/usr",
        "/usr",
        "--symlink",
        "usr/bin",
        "/bin",
        "--symlink",
        "usr/lib",
        "/lib",
        "--symlink",
        "usr/lib64",
        "/lib64",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--ro-bind",
        realpathSync(agy),
        "/opt/agy",
        "--ro-bind",
        process.execPath,
        "/opt/node",
        "--ro-bind",
        import.meta.filename,
        "/opt/test.mjs",
        "--ro-bind",
        resolve(process.env.PACKAGE_ROOT || ".", "dist"),
        "/opt/package/dist",
        "--ro-bind",
        resolve(process.env.PACKAGE_ROOT || ".", "prompts"),
        "/opt/package/prompts",
        "--bind",
        temp,
        "/home/fixture",
        "--chdir",
        "/home/fixture/ws",
        "--setenv",
        "HOME",
        "/home/fixture",
        "--setenv",
        "PATH",
        "/opt:/usr/bin:/bin",
        "--setenv",
        "TERM",
        "dumb",
        "/opt/node",
        "/opt/test.mjs",
        "inside",
        mode,
      ];
      const result = JSON.parse(
        execFileSync("/usr/bin/bwrap", args, { env: {}, timeout: 40000, encoding: "utf8" }),
      );
      console.log(result);
      assert.equal(result.signal, null);
      assert.equal(result.status, 0);
      assert.equal(result.calls.includes("native"), mode !== "deny");
      assert.ok(result.calls.includes("agent"));
      assert.equal(result.calls.includes("review"), !["defer", "failed"].includes(mode));
      assert.equal(result.ran, ["approve", "defer", "failed"].includes(mode));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
}
