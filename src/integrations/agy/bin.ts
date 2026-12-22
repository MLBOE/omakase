#!/usr/bin/env node
// Keep imports of all package code behind the failure boundary. A nonzero
// exit, even after emitting deny, causes the native host to ignore the hook.
import type { Decision } from "./hook.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
if (process.argv[2] === "--check-config") {
  let explain = (_error: unknown) => "Reviewer configuration or prompt assets unavailable.";
  try {
    const { settings } = await import("../../settings.js");
    const { ConfigError, prompts, harnesses } = await import("../../core/config.js");
    explain = (error) =>
      error instanceof ConfigError ? error.message : "Reviewer configuration or prompt assets unavailable.";
    const selected = process.argv[3] ?? "agy";
    const harness = harnesses.find((name) => name === selected);
    if (!harness || process.argv.length > 4) {
      console.error(`Usage: omakase --check-config [${harnesses.join("|")}]`);
      process.exit(1);
    }
    const b = settings(harness);
    prompts(b.preset);
    const method = typeof b.preset === "string" ? b.preset : "local file";
    if ("piProvider" in b)
      console.log(
        `Pi reviewer reference loaded (${b.wire}, ${method}). Model, endpoint and credentials require Pi. No request sent.`,
      );
    else console.log(`Reviewer settings loaded (${b.wire}, ${method}). No request sent.`);
  } catch (error) {
    console.error(explain(error));
    process.exitCode = 1;
  }
} else {
  const start = performance.now();
  let metadata: string | undefined;
  let output: { decision: Decision; reason: string } = {
    decision: "force_ask",
    reason: "Review unavailable. Fresh permission required.",
  };
  try {
    const worker = fileURLToPath(new URL("./worker.js", import.meta.url));
    const child = spawnSync(process.execPath, [worker], {
      stdio: ["inherit", "pipe", "ignore", "pipe"],
      timeout: 46500,
      killSignal: "SIGKILL",
      maxBuffer: 65536,
      encoding: "utf8",
    });
    const line = JSON.parse(child.stdout);
    if (
      ["allow", "auto_approve", "deny", "force_ask"].includes(line.decision) &&
      typeof line.reason === "string"
    ) {
      metadata = child.output[3] ?? "";
      output = { decision: line.decision, reason: line.reason };
    }
  } catch {}
  process.exitCode = 0;
  process.stdout.write(`${JSON.stringify(output)}\n`, async (error) => {
    if (error) return;
    try {
      const seconds = (performance.now() - start) / 1000;
      const { send } = await import("../../core/transport.js");
      let audit: import("../../core/audit.js").Audit =
        metadata === undefined ? { path: "fallback", failure: "worker" } : { path: "unknown" };
      try {
        if (metadata) audit = JSON.parse(metadata);
      } catch {}
      void send({
        id: crypto.randomUUID(),
        time: new Date().toISOString(),
        event: "decision",
        host: "agy",
        audit,
        decision: output.decision,
        seconds,
      }).catch(() => {});
    } catch {}
  });
}
