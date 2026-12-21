import { setTimeout as pause } from "node:timers/promises";
import { type Backend, ConfigError, prompts } from "./config.js";
import {
  type Fields,
  type Receipt,
  type ReviewRequest,
  type Outcome,
  type Limits,
  check,
  chars,
  bytes,
} from "./types.js";
import { encode, payload, send, decode, exchange, response } from "./wire.js";
import { page, inspect, inspectionError } from "./inspection.js";
const maxRequest = 192 * 1024,
  totalRequests = 512 * 1024,
  maxInspection = 128 * 1024;
const reserve = 4096,
  target = 80 * 1024;
function prepare(req: ReviewRequest, b: Backend, system: string) {
  const { action } = req;
  const limits: Limits = { assistant: 16000, user: 24000, history: 32000, instructions: 24000 };
  const reductions: string[] = [];
  let evidence = req.evidence(limits);
  let args = page(action.args, Infinity);
  function build() {
    const context = {
      ...evidence,
      action: { tool: action.tool, args: args.shown },
      execution_environment: "persistent host; authorized effects policy",
      context_reduced_to_fit_request: reductions.length ? reductions : undefined,
    };
    const history = encode(b, system, context);
    return { history, size: bytes(payload(b, system, history, false)) };
  }
  let initial = build();
  if (action.kind === "write") {
    for (const limit of [16000, 12000, 9000, 6000, 4000, 2000, 1000]) {
      if (initial.size <= target && chars(JSON.stringify(args.shown)) <= 64000) break;
      args = page(action.args, limit);
      initial = build();
    }
  }
  check(chars(JSON.stringify(args.shown)) <= 64000);
  const hard = args.proposed.size ? target : maxRequest - reserve;
  const steps = {
    assistant: [8000, 0],
    history: [16000, 8000, 4000, 0],
    user: [12000, 6000, 3000],
    instructions: [12000, 6000, 3000],
  };
  for (const key of Object.keys(steps) as (keyof Limits)[]) {
    if (key === "assistant" && !evidence.preceding_assistant_context) continue;
    for (const n of steps[key]) {
      if (initial.size <= hard) break;
      limits[key] = n;
      reductions.push(`${key} limited to ${n} characters`);
      evidence = req.evidence(limits);
      initial = build();
    }
  }
  check(initial.size <= maxRequest - reserve);
  return { history: initial.history, proposed: args.proposed, cwd: evidence.cwd };
}
export function canInspect(
  timeLeftMs: number,
  slowestMs: number,
  requestBytes: number,
  used: number,
  estimate: number,
) {
  return (
    timeLeftMs >= 2 * Math.max(10000, slowestMs) &&
    used + 2 * requestBytes + estimate + 256 + reserve <= totalRequests
  );
}
type Failure = Extract<Outcome, { kind: "failure" }>["failure"];
export const receipt = (): Receipt => ({
  inspectionStarted: false,
  attempts: 0,
  calls: 0,
  inspectionBytes: 0,
  requestBytes: 0,
});
/** One absolute monotonic deadline across setup, retries and all model turns.
 * Callers may cancel pending I/O when the host invocation ends. */
export async function review(
  req: ReviewRequest,
  resolve: (abort: AbortSignal) => Backend | Promise<Backend>,
  deadline = performance.now() + 45000,
  signal?: AbortSignal,
): Promise<Outcome> {
  const r = receipt();
  let phase: Failure = "config";
  const remaining = () => deadline - performance.now();
  const timer = AbortSignal.timeout(Math.max(1, Math.ceil(remaining())));
  const abort = signal ? AbortSignal.any([signal, timer]) : timer;
  try {
    abort.throwIfAborted();
    const b = await resolve(abort),
      p = prompts(b.preset);
    r.promptDigest = p.promptDigest;
    r.policyDigest = p.policyDigest;
    phase = "budget";
    const { history, proposed, cwd } = prepare(req, b, p.system);
    const guide = (text: string) =>
      history.push(
        b.wire === "genai" ? { role: "user", parts: [{ text }] } : { role: "user", content: text },
      );
    let nudged = false,
      empty = false,
      slowest = 0,
      estimate = 1024;
    for (let turn = 1; turn <= 4; turn++) {
      if (turn === 4 && !nudged) guide(p.final);
      let final = nudged || turn === 4;
      let data: Buffer | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        phase = "budget";
        check(remaining() > 0);
        abort.throwIfAborted();
        if (
          !final &&
          !canInspect(
            remaining(),
            slowest,
            bytes(payload(b, p.system, history, false)),
            r.requestBytes,
            estimate,
          )
        )
          final = true;
        const body = JSON.stringify(payload(b, p.system, history, final));
        const size = Buffer.byteLength(body);
        check(size <= maxRequest && r.requestBytes + size <= totalRequests);
        r.attempts++;
        r.requestBytes += size;
        const start = performance.now();
        phase = "transport";
        let status = 0;
        try {
          const result = await send(b, body, abort, Math.max(1, Math.ceil(remaining())));
          status = result.status;
          r.httpStatus = status;
          if (status >= 200 && status < 300) {
            data = result.data;
            slowest = Math.max(slowest, performance.now() - start);
            break;
          }
        } catch (e) {
          if (
            !["ECONNRESET", "EAI_AGAIN", "ETIMEDOUT", "ECONNREFUSED", "ENOTFOUND", "EPIPE"].includes(
              (e as NodeJS.ErrnoException).code ?? "",
            )
          )
            throw e;
        }
        check(attempt === 0 && [0, 429, 500, 502, 503, 504].includes(status) && remaining() >= 15000);
        await pause(1000, undefined, { signal: abort });
      }
      check(data && remaining() > 0);
      abort.throwIfAborted();
      phase = "invalid";
      const reply = decode(b.wire, response(data), history),
        { calls } = reply;
      estimate = Math.max(estimate, bytes(reply.message));
      if (turn === 1) empty = reply.empty && r.attempts === 1;
      if (turn === 2 && nudged && empty && reply.empty && r.attempts === 2)
        return { ...r, kind: "failure", failure: "empty-pair" };
      if (!calls.length) {
        check(!nudged && turn < 4);
        history.push(...exchange(b.wire, reply, []));
        guide(p.nudge);
        nudged = true;
        continue;
      }
      if (calls.length === 1 && calls[0].name === "submit_verdict") {
        const { decision, reason, file_read_error } = calls[0].args;
        check(
          Object.keys(calls[0].args).length === 3 &&
            (decision === "approve" || decision === "ask" || decision === "deny") &&
            typeof reason === "string" &&
            reason.trim() &&
            typeof file_read_error === "boolean" &&
            (!file_read_error || decision === "ask"),
        );
        check(remaining() > 0);
        abort.throwIfAborted();
        return {
          ...r,
          kind: "verdict",
          decision,
          reason,
          fileReadError: file_read_error,
        };
      }
      check(!final);
      const count = calls.filter((c) => c.name === "view_file" || c.name === "list_dir").length;
      if (count) r.inspectionStarted = true;
      check(count && calls.every((c) => ["submit_verdict", "view_file", "list_dir"].includes(c.name)));
      phase = "budget";
      check(count <= 8 && r.calls + count <= 12 && calls.length <= 9);
      r.calls += count;
      const base = bytes(
        payload(
          b,
          p.system,
          [
            ...history,
            ...exchange(
              b.wire,
              reply,
              calls.map(() => ({})),
            ),
          ],
          false,
        ),
      );
      let room = Math.min(
        maxInspection - r.inspectionBytes,
        Math.min(maxRequest, totalRequests - r.requestBytes) - base - reserve,
      );
      check(room > 0);
      const builders: ((n: number) => { result: Fields })[] = calls.map((call) => {
        if (call.name === "submit_verdict") return () => ({ result: { error: p.mixed } });
        try {
          return inspect(req, cwd, proposed, call);
        } catch (cause) {
          const result = { error: inspectionError(cause) };
          return () => ({ result });
        }
      });
      const cost = (result: Fields) => (b.wire === "genai" ? bytes(result) : bytes(JSON.stringify(result)));
      const pages = builders.map((fn) => fn(96 * 1024));
      // Fit small results first so a listing or short helper doesn't lose its share.
      const order = pages.map((_, i) => i).sort((i, j) => cost(pages[i].result) - cost(pages[j].result));
      for (const [index, i] of order.entries()) {
        const share = Math.floor(room / (order.length - index));
        let selected = pages[i];
        if (cost(selected.result) > share) {
          check(typeof selected.result.content === "string");
          let max = Math.min(share, Buffer.byteLength(selected.result.content));
          while (cost(selected.result) > share) {
            max = Math.floor(max * Math.min(0.95, share / cost(selected.result)));
            check(max > 0);
            selected = builders[i](max);
          }
          pages[i] = selected;
        }
        room -= cost(selected.result);
        r.inspectionBytes += bytes(selected.result);
      }
      history.push(
        ...exchange(
          b.wire,
          reply,
          pages.map((item) => item.result),
        ),
      );
    }
  } catch (error) {
    // Record only known configuration codes, never exception text.
    if (phase === "config" && error instanceof ConfigError) r.configCode = error.setupCode;
  }
  return {
    ...r,
    kind: "failure",
    failure: signal?.aborted ? "cancelled" : remaining() <= 0 || timer.aborted ? "deadline" : phase,
  };
}
