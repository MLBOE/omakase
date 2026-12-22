// Optional host-side handoff. Both adapters load it only after deciding.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Message } from "./audit.js";

export function send(message: Message, environment = process.env): Promise<void> {
  return new Promise<void>((done) => {
    if (process.platform !== "linux") return done();
    const { HOME, XDG_STATE_HOME, OMAKASE_LOG, AGY_APPROVE_LOG } = environment;
    const payload = JSON.stringify(message, (_key, value) =>
      typeof value === "string" && value.length > 512 ? "" : value,
    );
    if (Buffer.byteLength(payload) > 16384) return done();
    const writer = fileURLToPath(new URL("./append.js", import.meta.url));
    const child = spawn("/usr/bin/timeout", ["--foreground", "-s", "KILL", "3", process.execPath, writer], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      cwd: "/",
      env: { HOME, XDG_STATE_HOME, OMAKASE_LOG, AGY_APPROVE_LOG },
    });
    child.once("error", done).once("close", done);
    child.unref();
    child.stdin.on("error", () => {});
    child.stdin.end(payload, () => child.stdin.destroy());
  });
}
