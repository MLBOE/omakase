import { writeSync } from "node:fs";
import { stdin } from "../../input.js";
import { decide, native } from "./hook.js";
let event: unknown;
const start = performance.now();
let result: Awaited<ReturnType<typeof decide>>;
try {
  event = await stdin(8 * 1024 * 1024);
  result = await decide(event, start + 45000);
} catch {
  result = {
    decision: "force_ask",
    reason: "Review unavailable. Fresh permission required.",
    audit: { path: "error", failure: "invalid_event" },
  };
}
// Diagnostics have a separate pipe. Missing or malformed metadata cannot
// change the supervisor's parsing of the decision.
writeSync(1, `${JSON.stringify({ decision: result.decision, reason: result.reason })}\n`);
try {
  // Bound the worker pipe without loading any optional code in the supervised worker.
  writeSync(
    3,
    JSON.stringify({ ...native(event), ...result.audit }, (_key, value) =>
      typeof value === "string" && value.length > 512 ? "" : value,
    ),
  );
} catch {}
