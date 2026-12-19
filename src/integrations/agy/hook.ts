import { review } from "../../core/review.js";
import { settings } from "../../settings.js";
import { instructions } from "../../core/paths.js";
import { object, check, type Fields, type Outcome, shorten } from "../../core/types.js";
import { location } from "./paths.js";
import { history } from "./history.js";
import { uuid } from "./trajectory.js";
import { reuse } from "./state.js";
const writes = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "create_file",
  "replace_file_content",
  "multi_replace_file_content",
]);
type Decision = "force_ask" | "allow" | "auto_approve" | "deny";
interface Result {
  decision: Decision;
  reason: string;
  audit?: Fields;
  remember?: () => void;
}
export function decisionFor(result: Outcome, mutating: boolean): Decision {
  if (result.kind === "failure")
    return mutating && (result.inspectionStarted || result.failure === "empty-pair") ? "deny" : "force_ask";
  return ({ approve: "auto_approve", ask: "force_ask", deny: "deny" } as const)[result.decision];
}
export async function decide(event: unknown, deadline: number): Promise<Result> {
  check(object(event) && object(event.toolCall));
  const { name, args: input } = event.toolCall;
  check(typeof name === "string" && name && object(input));
  const command = name === "run_command",
    write = writes.has(name);
  if (!command && !write && name !== "read_file")
    return { decision: "allow", reason: "Outside review scope." };
  if (command) {
    check(typeof input.CommandLine === "string" && input.CommandLine);
    if (input.BypassSandbox === undefined || input.BypassSandbox === false)
      return { decision: "allow", reason: "Sandbox policy applies." };
  }
  const target = command ? undefined : (input.Path ?? input.TargetFile);
  check(
    command ||
      (typeof target === "string" && target && (!("TargetFile" in input) || target === input.TargetFile)),
  );
  const loc = location(event, target as string | undefined);
  const audit = {
    tool: name,
    conversation:
      typeof event.conversationId === "string" && uuid.test(event.conversationId)
        ? event.conversationId
        : undefined,
    step: Number.isSafeInteger(event.stepIdx) ? event.stepIdx : undefined,
  };
  if (!command && loc.ordinary(write))
    return {
      decision: "auto_approve",
      reason: "Ordinary file. Main agent must follow applicable instructions.",
      audit: { ...audit, path: "file_fast", attempts: 0 },
    };
  const previous = await history(event, name, input);
  const memo = command ? undefined : reuse(event.conversationId);
  const args = { ...input };
  delete args.toolSummary;
  const result = await review(
    {
      action: { kind: command ? "command" : write ? "write" : "read", tool: name, args },
      evidence: (limits) => ({
        cwd: loc.cwd,
        workspaces: loc.workspaces,
        agent_artifact_dir: loc.agent_artifact_dir,
        why_reviewed: command
          ? "command runs outside the terminal sandbox"
          : "file effects and applicable restrictions",
        ...previous(limits),
        standing_instructions: instructions(loc.rules, limits.instructions),
      }),
      notice: memo?.notice,
    },
    settings,
    deadline,
  );
  const decision = decisionFor(result, command || write);
  const reason =
    result.kind === "verdict"
      ? shorten(result.reason, 2000)
      : decision === "deny"
        ? "Technical stop. Review incomplete. Retry with narrower scope."
        : "Review unavailable. Fresh permission required.";
  const { attempts, requestBytes, inspectionBytes, inspectionStarted, calls, promptDigest, policyDigest, httpStatus, configCode } =
    result;
  const dest = loc.dest;
  const remember =
    decision === "auto_approve" &&
    name === "write_file" &&
    dest &&
    dest.raw === dest.real &&
    memo &&
    !result.incomplete.includes("Content")
      ? () => memo.record(dest.real, args, deadline)
      : undefined;
  return {
    decision,
    reason,
    remember,
    audit: {
      ...audit,
      path: result.kind === "verdict" ? "model" : "error",
      attempts,
      requestBytes,
      inspectionBytes,
      inspectionStarted,
      calls,
      promptDigest,
      policyDigest,
      httpStatus,
      configCode,
      verdict: result.kind === "verdict" ? result.decision : null,
      failure: result.kind === "failure" ? result.failure : undefined,
      technical_stop: result.kind === "failure" && decision === "deny",
    },
  };
}
