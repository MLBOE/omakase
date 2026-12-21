/** Untrusted JSON objects are checked at each wire boundary before use. */
export type Fields = Record<string, unknown>;
export interface Action {
  kind: "command" | "write" | "read";
  tool: string;
  /** Full effective arguments. Only write strings can be paged. */
  args: Fields;
}
export interface Evidence {
  cwd: string;
  workspaces: string[];
  agent_artifact_dir?: string;
  /** Host sandbox evidence for this proposal. A bypass request does not prove execution.
   * Unsandboxed means the executor supplies no sandbox. Unknown gives no containment guarantee. */
  containment: "bypass_requested" | "unsandboxed" | "unknown";
  why_reviewed: string;
  user_turns: string[];
  transcript_start_omitted: boolean;
  /** Records unavailable within the returned history, independent of leading truncation. */
  transcript_gaps?: string;
  standing_instructions: Fields[];
  recent_agent_actions: unknown[];
  preceding_assistant_context?: unknown[];
  delegated_task?: string;
  root_user_turns?: string[];
  root_transcript?: string;
}
/** Limits in Unicode code points, reapplied by the owner of each evidence source. */
export interface Limits {
  assistant: number;
  history: number;
  user: number;
  instructions: number;
}
export interface ReviewRequest {
  action: Action;
  evidence: (limits: Limits) => Evidence;
  /** Inspection checks both resolved and distinct lexical paths for host exclusions. */
  withheld?: (path: string) => boolean;
}
export interface Receipt {
  inspectionStarted: boolean;
  calls: number;
  attempts: number;
  requestBytes: number;
  /** Latest response status, if an HTTP response arrived. */
  httpStatus?: number;
  /** Fixed setup failure code. Contains no user-provided values. */
  configCode?: import("./config.js").ConfigError["setupCode"];
  inspectionBytes: number;
  policyDigest?: string;
  promptDigest?: string;
}
export type Outcome = Receipt &
  (
    | { kind: "verdict"; decision: "approve" | "ask" | "deny"; reason: string; fileReadError: boolean }
    | { kind: "failure"; failure: "cancelled" | "deadline" | "config" | "transport" | "budget" | "invalid" | "empty-pair" }
  );
export function object(x: unknown): x is Fields {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
export function check(ok: unknown): asserts ok {
  if (!ok) throw Error("invalid review data");
}
export function chars(s: string) {
  return Array.from(s).length;
}
export function shorten(s: string, n: number) {
  const a = Array.from(s);
  if (a.length <= n) return s;
  const k = Math.max(1, Math.floor((n - 17) / 2));
  return `${a.slice(0, k).join("")}…[truncated]…${a.slice(-k).join("")}`;
}
export const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
/** Reject duplicate decoded keys (including Unicode escapes), excessive nesting,
 * non-finite numbers and unpaired surrogates before passing data to an adapter. */
export function parse(text: string): unknown {
  const result = JSON.parse(text);
  const stack: Set<string>[] = [];
  for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const t = m[0];
    if (t === "{" || t === "[") {
      check(stack.length < 80);
      stack.push(new Set());
    } else if (t === "}" || t === "]") stack.pop();
    else if (t.startsWith('"')) {
      const key = t.endsWith(":");
      const s: string = JSON.parse(key ? t.slice(0, -1) : t);
      check(s.isWellFormed());
      if (key) {
        const names = stack.at(-1);
        check(names && !names.has(s));
        names.add(s);
      }
    } else check(Number.isFinite(Number(t)));
  }
  return result;
}
export function utf8(data: Uint8Array, partial = false) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data, { stream: partial });
}
