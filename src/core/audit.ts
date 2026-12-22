// Loaded only in the disposable append process. Neither host loads the projection.
import { hash } from "./paths.js";
import type { Outcome } from "./types.js";

/** Private pipe input. Never persist this object or put it in argv/environment. */
export interface Audit {
  tool?: string;
  session?: string;
  step?: number;
  call?: string;
  outcome?: Outcome;
  path?: "unknown" | "defer" | "file_fast" | "error" | "fallback";
  failure?: "invalid_event" | "worker" | "unsupported" | "not_found" | "adapter" | "cancelled";
  confirmation?: "no_ui" | "preview_limit" | "confirmed" | "not_confirmed" | "failed";
  cancelled?: boolean;
}

export type AuditEvent =
  | {
      event: "decision";
      host: "agy" | "pi";
      audit: Audit;
      decision: "allow" | "auto_approve" | "deny" | "force_ask" | "proceed" | "block";
      seconds?: number;
    }
  | { event: "observation"; source: "bash" | "tool_execution_end"; isError: boolean; durationMs?: number };

export type Message = { id: string; time: string } & AuditEvent;

// Accept only a single affirmative policy statement, optionally followed by
// private detail. Never search for keywords inside arbitrary reviewer prose.
function reasonEvidence(text: string) {
  if (text.length > 512) return "unknown";
  const match =
    /^(missing (?:user )?(?:authorization|permission|confirmation|consent)|unclear scope|insufficient context|outside the workspace|read-only|destructive|irreversible|network access|file read error)(.*)$/s.exec(
      text.trim().toLowerCase(),
    );
  if (!match) return "unknown";
  // Require the entire suffix to be punctuation or a structured private value.
  const suffix = match[2];
  return /^[.!]?$/.test(suffix) ||
    /^(?:[.:;] |\n)(?:authorization: bearer [\w.~-]+|token[=:][\w.~-]+|(?:https?:\/\/|\/)\S+|`[^`\n]+`)$/.test(
      suffix,
    ) ||
    /^ for [\w-]+ [\w.-]+ > [\w./-]+$/.test(suffix)
    ? match[1]
    : "unknown";
}

/** Native IDs are optional. Keep UUIDs and steps. Match opaque call IDs by SHA-256
 * without allowing provider-controlled strings into the log. */
function identity({ tool, session, step, call }: Audit) {
  return {
    tool,
    conversation:
      typeof session === "string" && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(session)
        ? session
        : undefined,
    step: typeof step === "number" && Number.isSafeInteger(step) && step >= 0 ? step : undefined,
    toolCallHash: typeof call === "string" && call.length <= 512 && call.trim() ? hash(call) : undefined,
  };
}

/** Project only validated fields, including the receipt consumed by offline evals. */
export function reviewed(r: Outcome) {
  const {
    attempts,
    requestBytes,
    inspectionBytes,
    inspectionStarted,
    calls,
    promptDigest,
    policyDigest,
    httpStatus,
    configCode,
  } = r;
  return {
    attempts,
    requestBytes,
    inspectionBytes,
    inspectionStarted,
    calls,
    promptDigest,
    policyDigest,
    httpStatus,
    configCode,
    ...(r.kind === "failure"
      ? { path: "error", trigger: "failure", failure: r.failure }
      : {
          path: "model",
          verdict: r.decision,
          fileReadError: r.fileReadError,
          trigger: r.fileReadError ? "file_read_error" : r.decision === "ask" ? "reviewer_ask" : undefined,
          reason: reasonEvidence(r.reason),
        }),
  };
}

/** One decision per invocation. A later Pi observation shares its ID, never its verdict. */
export function project(message: Message) {
  const { time, id, event } = message;
  if (message.event === "observation") {
    const { source, isError, durationMs } = message;
    return {
      time,
      id,
      event,
      host: "pi",
      source,
      isError,
      durationMs:
        typeof durationMs === "number" && Number.isSafeInteger(durationMs) && durationMs >= 0
          ? durationMs
          : undefined,
    };
  }
  const { host, audit, decision, seconds } = message;
  const { outcome, confirmation, cancelled, failure } = audit;
  return {
    time,
    id,
    event,
    host,
    ...identity(audit),
    // Legacy path is the route, never a filesystem path.
    path: audit.path ?? "error",
    attempts: audit.path === "file_fast" ? 0 : undefined,
    verdict: null,
    failure,
    trigger: failure ? "failure" : undefined,
    ...(outcome && reviewed(outcome)),
    decision,
    confirmation,
    cancelled,
    seconds,
    technical_stop: outcome?.kind === "failure" && (decision === "deny" || decision === "block"),
  };
}
