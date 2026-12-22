import { review } from "../../core/review.js";
import { settings } from "../../settings.js";
import { instructions } from "../../core/paths.js";
import { object, check, type Outcome, shorten } from "../../core/types.js";
import { location } from "./paths.js";
import type { Audit } from "../../core/audit.js";
import { history } from "./history.js";
const writes = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "create_file",
  "replace_file_content",
  "multi_replace_file_content",
]);
export type Decision = "force_ask" | "allow" | "auto_approve" | "deny";
interface Result {
  decision: Decision;
  reason: string;
  audit: Audit;
}
export function decisionFor(result: Outcome, mutating: boolean): Decision {
  if (result.kind === "failure")
    return mutating && (result.inspectionStarted || result.failure === "empty-pair") ? "deny" : "force_ask";
  return ({ approve: "auto_approve", ask: "force_ask", deny: "deny" } as const)[result.decision];
}
export function native(event: unknown) {
  if (!object(event)) return {};
  const call = object(event.toolCall) ? event.toolCall : {};
  const name = call.name;
  const tool =
    typeof name === "string" && (writes.has(name) || name === "run_command" || name === "read_file")
      ? name
      : undefined;
  return {
    tool,
    session: typeof event.conversationId === "string" ? event.conversationId : undefined,
    step: typeof event.stepIdx === "number" ? event.stepIdx : undefined,
    call: typeof call.id === "string" ? call.id : undefined,
  };
}

export async function decide(event: unknown, deadline: number): Promise<Result> {
  check(object(event) && object(event.toolCall));
  const { name, args: input } = event.toolCall;
  check(typeof name === "string" && name && object(input));
  const command = name === "run_command",
    write = writes.has(name);
  if (!command && !write && name !== "read_file")
    return { audit: { path: "defer" }, decision: "allow", reason: "Outside review scope." };
  if (command) {
    check(typeof input.CommandLine === "string" && input.CommandLine);
    if (input.BypassSandbox == null || input.BypassSandbox === false)
      return { audit: { path: "defer" }, decision: "allow", reason: "Sandbox policy applies." };
  }
  const target = command ? undefined : (input.Path ?? input.TargetFile);
  check(
    command ||
      (typeof target === "string" && target && (!("TargetFile" in input) || target === input.TargetFile)),
  );
  const loc = location(event, target as string | undefined);
  if (!command && loc.ordinary(write))
    return {
      decision: "auto_approve",
      reason: "Ordinary file. Main agent must follow applicable instructions.",
      audit: { path: "file_fast" },
    };
  const previous = history(event, name, input);
  const args = { ...input };
  delete args.toolSummary;
  // Match native transcript arguments above before translating the current request.
  if (command) delete args.BypassSandbox;
  const result = await review(
    {
      action: { kind: command ? "command" : write ? "write" : "read", tool: name, args },
      withheld: previous.withheld,
      evidence: (limits) => ({
        cwd: loc.cwd,
        workspaces: loc.workspaces,
        agent_artifact_dir: loc.agent_artifact_dir,
        containment: command && input.BypassSandbox === true ? "bypass_requested" : "unknown",
        why_reviewed: command ? "terminal sandbox check" : "file effects and applicable restrictions",
        ...previous.evidence(limits),
        standing_instructions: instructions(loc.rules, limits.instructions, previous.withheld),
      }),
    },
    () => settings(),
    deadline,
  );
  const decision = decisionFor(result, command || write);
  const reason =
    result.kind === "verdict"
      ? shorten(result.reason, 2000)
      : decision === "deny"
        ? "Technical stop. Review incomplete. Retry with narrower scope."
        : "Review unavailable. Fresh permission required.";
  return { decision, reason, audit: { outcome: result } };
}
