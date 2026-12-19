#!/usr/bin/env node
// Keep imports of all package code behind the failure boundary. A nonzero
// exit, even after emitting deny, causes the native host to ignore the hook.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
if (process.argv.length === 3 && process.argv[2] === "--check-config") {
  try {
    const { settings } = await import("../../settings.js");
    const b = settings();
    const { prompts } = await import("../../core/config.js");
    prompts(b.preset);
    console.log(`Reviewer settings loaded (${b.wire}, ${b.preset}). No request sent.`);
  } catch {
    console.error(
      "Reviewer configuration or prompt assets unavailable. Check the file and required environment variables.",
    );
    process.exitCode = 1;
  }
} else {
  let output = { decision: "force_ask", reason: "Review unavailable. Fresh permission required." };
  try {
    const worker = fileURLToPath(new URL("./worker.js", import.meta.url));
    const child = spawnSync(process.execPath, [worker], {
      stdio: ["inherit", "pipe", "ignore"],
      timeout: 46500,
      killSignal: "SIGKILL",
      maxBuffer: 65536,
      encoding: "utf8",
    });
    const line = JSON.parse(child.stdout);
    if (
      ["allow", "auto_approve", "deny", "force_ask"].includes(line.decision) &&
      typeof line.reason === "string"
    )
      output = { decision: line.decision, reason: line.reason };
  } catch {}
  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = 0;
}
