import { writeSync } from "node:fs";
import { stdin } from "../../input.js";
import { decide } from "./hook.js";
import { log } from "./state.js";
const start = performance.now();
let result: Awaited<ReturnType<typeof decide>>;
try {
  result = await decide(await stdin(8 * 1024 * 1024), start + 45000);
} catch {
  result = {
    decision: "force_ask",
    reason: "Review unavailable. Fresh permission required.",
    audit: { path: "error", failure: "invalid_event" },
  };
}
// Commit the decision first. The outer supervisor retains this line even
// when optional diagnostics stall or throw.
writeSync(1, `${JSON.stringify({ decision: result.decision, reason: result.reason })}\n`);
try {
  if (result.audit)
    log({ ...result.audit, decision: result.decision, seconds: (performance.now() - start) / 1000 });
} catch {}
