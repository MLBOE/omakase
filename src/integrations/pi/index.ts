// Pi 1.10.0 extension. Only the reviewer may turn a built-in call into an automatic grant.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBashToolDefinition,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";

import type { Audit, AuditEvent } from "../../core/audit.js";
import { paths } from "../../core/paths.js";
import { ConfigError } from "../../core/config.js";
import { chars, shorten } from "../../core/types.js";
import { reviewPi, supportsBuiltin } from "./review.js";

const extensionPath = fileURLToPath(import.meta.url);

// Escape control characters that could distort a terminal confirmation.
function visible(text: string) {
  return text.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Escape terminal control characters for display.
    /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

// Pi resolves relative paths lexically, strips one @, expands ~/ and accepts file URLs.
// Use the same lexical target as the host even when symlinks are present.
function action(event: ToolCallEvent, cwd: string) {
  const { toolName: tool, input } = event;
  if (tool === "powershell") return input;
  if ("Path" in input || "toolSummary" in input) return;
  const rawPath = "path" in input ? input.path : undefined;
  if (rawPath !== undefined && typeof rawPath !== "string") return;
  let path = (rawPath || ".").replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
  // Pi converts MSYS/WSL drive spellings on Windows. Reject ambiguous rooted paths.
  if (process.platform === "win32" && /^[\\/]/.test(path)) return;
  if (path === "~" || path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\")))
    path = homedir() + path.slice(1);
  if (path.startsWith("file://")) path = fileURLToPath(path);
  path = process.platform === "win32" ? paths(cwd, path).raw : resolve(cwd, path);
  // read may try alternate Unicode spellings of a missing file. Never approve a guessed path.
  if (tool === "read" && !existsSync(path)) return "not_found" as const;
  return { ...input, path };
}

function block(ctx: ExtensionContext, message: string) {
  const reason = `Omakase blocked this call. ${message}`;
  // Print mode may only display the final assistant text, never the tool error.
  if (!ctx.hasUI) process.stderr.write(`${reason}\n`);
  return { block: true, reason };
}

export default function omakase(pi: ExtensionAPI) {
  // The host owns this queue so even a missing or broken transport cannot
  // prevent registration. Count the deferred import in the shutdown budget.
  const handoffs = new Set<Promise<void>>();
  // Keep a failed load failed. Pi can otherwise return partial exports on a second import.
  let transport: Promise<typeof import("../../core/transport.js")> | undefined;
  function queue(event: AuditEvent, id?: string) {
    try {
      if (process.platform !== "linux") return;
      const invocation = id ?? crypto.randomUUID();
      const time = new Date().toISOString();
      const { HOME, XDG_STATE_HOME, OMAKASE_LOG, AGY_APPROVE_LOG } = process.env;
      const work = new Promise<void>((resolve) => setImmediate(resolve))
        .then(() => {
          transport ??= import("../../core/transport.js");
          return transport;
        })
        .then(({ send }) =>
          send({ id: invocation, time, ...event }, { HOME, XDG_STATE_HOME, OMAKASE_LOG, AGY_APPROVE_LOG }),
        )
        .catch(() => {});
      handoffs.add(work);
      void work.then(() => handoffs.delete(work));
      return invocation;
    } catch {}
  }
  function record(audit: Audit, decision: "proceed" | "block") {
    return queue({ event: "decision", host: "pi", audit, decision });
  }
  function observe(
    id: string | undefined,
    result: Omit<Extract<AuditEvent, { event: "observation" }>, "event">,
  ) {
    if (id && typeof result.isError === "boolean") queue({ event: "observation", ...result }, id);
  }

  // A persisted role=user alone is ambiguous. Match live input to the actual message object
  // that Pi appends after message_end. Re-check branch membership on every call.
  let lifetime = new AbortController();
  let witnessed = new WeakMap<object, string>();
  let pending: string | undefined;
  let instructions: string[] = [];
  // Pi emits starts before argument validation. An invalid sibling can finish
  // without ever reaching tool_call, so track ambiguity from the first start.
  const pendingResults = new Map<
    string,
    { outstanding: number; ambiguous: boolean; tool: string; id?: string }
  >();
  let overflow = false;
  pi.on("tool_execution_start", ({ toolCallId, toolName }) => {
    if (overflow || typeof toolCallId !== "string" || toolCallId.length > 512 || !toolCallId.trim()) return;
    const pending = pendingResults.get(toolCallId);
    if (pending) {
      pending.outstanding++;
      pending.ambiguous = true;
    } else if (pendingResults.size >= 512) {
      overflow = true;
      pendingResults.clear();
    } else {
      pendingResults.set(toolCallId, { outstanding: 1, ambiguous: false, tool: toolName });
    }
  });
  pi.on("tool_execution_end", ({ toolCallId, toolName, isError, durationMs }) => {
    const pending = pendingResults.get(toolCallId);
    if (!pending || --pending.outstanding > 0) return;
    pendingResults.delete(toolCallId);
    if (!pending.ambiguous && pending.tool === toolName)
      observe(pending.id, { source: "tool_execution_end", isError, durationMs });
  });
  function resetSession() {
    overflow = false;
    pendingResults.clear();
    lifetime.abort();
    witnessed = new WeakMap();
    pending = undefined;
    instructions = [];
  }
  pi.on("session_shutdown", async () => {
    resetSession();
    if (!handoffs.size) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(handoffs),
      new Promise<void>((done) => {
        timer = setTimeout(done, 500);
      }),
    ]);
    clearTimeout(timer);
  });
  pi.on("session_start", () => {
    resetSession();
    lifetime = new AbortController();
  });
  pi.on("input", (event) => {
    pending =
      event.source === "interactive" && !event.images?.length && event.text.length <= 24000
        ? event.text
        : undefined;
  });
  pi.on("before_agent_start", (event) => {
    instructions = event.systemPromptOptions.contextFiles.map((file) => file.path);
  });
  pi.on("message_end", ({ message }) => {
    if (message.role !== "user") return;
    const content = message.content;
    const text =
      typeof content === "string"
        ? content
        : content.length === 1 && content[0].type === "text"
          ? content[0].text
          : undefined;
    if (pending && text === pending) witnessed.set(message, pending);
    pending = undefined;
  });

  function start(tool: string, call: string, ctx: ExtensionContext): Audit {
    let session: string | undefined;
    try {
      session = ctx.sessionManager.getSessionId();
    } catch {}
    return { tool: tool === "bash" || supportsBuiltin(tool) ? tool : undefined, session, call };
  }

  async function authorize(
    audit: Audit,
    tool: string,
    input: Record<string, unknown>,
    ctx: ExtensionContext,
    toolSignal?: AbortSignal,
  ) {
    const signal = AbortSignal.any([
      lifetime.signal,
      ...(ctx.signal ? [ctx.signal] : []),
      ...(toolSignal ? [toolSignal] : []),
    ]);
    try {
      if (signal.aborted) return block(ctx, "Cancelled.");
      const session = ctx.sessionManager;
      const turns: string[] = [];
      let startOmitted = false;
      let gaps = false;
      for (const entry of session.getBranch()) {
        if (entry.type !== "message" || entry.message.role !== "user") continue;
        const text = witnessed.get(entry.message);
        if (text) turns.push(text);
        else if (!turns.length) startOmitted = true;
        else gaps = true;
      }
      const proposal = { tool, input: structuredClone(input), cwd: ctx.cwd };
      const result = await reviewPi(
        proposal,
        {
          turns,
          startOmitted,
          gaps,
          rules: instructions,
          privateDirs: [
            session.getSessionDir(),
            resolve(getAgentDir(), "sessions"),
            resolve(getAgentDir(), "models.json"),
            resolve(getAgentDir(), "auth.json"),
          ],
        },
        signal,
        ctx.modelRegistry,
      );
      audit.outcome = result;
      if (signal.aborted) return block(ctx, "Cancelled.");
      if (result.kind === "failure")
        return block(
          ctx,
          result.configCode
            ? new ConfigError(result.configCode).message
            : "Review unavailable or incomplete. Check reviewer configuration.",
        );
      if (result.decision === "approve") return;
      if (result.decision === "deny") return block(ctx, "Reviewer denied permission.");
      if (!ctx.hasUI) {
        audit.confirmation = "no_ui";
        return block(ctx, "Cannot obtain explicit confirmation.");
      }

      const details = visible(JSON.stringify(proposal));
      const reason = shorten(visible(result.reason), 500);
      const previewBudget = 4096 - chars(reason) - 2;
      const truncated = chars(details) > previewBudget;
      if (truncated && tool !== "write" && tool !== "edit") {
        audit.confirmation = "preview_limit";
        return block(ctx, "Cannot display the complete proposal for confirmation.");
      }
      const marker = "Preview shortened. Confirmation applies to this call's full file proposal.\n";
      const preview = truncated ? marker + shorten(details, previewBudget - chars(marker)) : details;
      audit.confirmation = "failed";
      const confirmed = await ctx.ui.confirm(
        "Omakase requires permission for this call",
        `${reason}\n\n${preview}`,
        {
          signal,
          timeout: 60000,
        },
      );
      audit.confirmation = confirmed === true ? "confirmed" : "not_confirmed";
      if (confirmed !== true || signal.aborted) return block(ctx, "Permission was not granted.");
    } catch {
      audit.failure = "adapter";
      return block(ctx, "Review or confirmation failed.");
    } finally {
      if (signal.aborted) {
        audit.cancelled = true;
        if (!audit.outcome) audit.failure = "cancelled";
      }
    }
  }

  // Own Bash execution so the same command, including its prefix, is reviewed and run.
  // Pi's built-in Bash captures settings when the tool is constructed.
  const bash = createBashToolDefinition(process.cwd());
  pi.registerTool({
    ...bash,
    defaultActive: false,
    async execute(id, { command, timeout }, signal, onUpdate, ctx) {
      const { shellPath, shellCommandPrefix } = pi.getSettings();
      const input = { command: shellCommandPrefix ? `${shellCommandPrefix}\n${command}` : command, timeout };
      const sessionSignal = lifetime.signal;
      const audit = start("bash", id, ctx);
      const rejection = await authorize(audit, "bash", { ...input, shellPath }, ctx, signal);
      if (rejection) {
        record(audit, "block");
        throw Error(rejection.reason);
      }
      if (signal?.aborted || ctx.signal?.aborted || sessionSignal.aborted) {
        record({ ...audit, cancelled: true }, "block");
        throw Error(block(ctx, "Cancelled.").reason);
      }
      const invocation = record(audit, "proceed");
      const executor = createBashToolDefinition(ctx.cwd, { shellPath });
      try {
        const result = await executor.execute(id, input, signal, onUpdate, ctx);
        observe(invocation, { source: "bash", isError: false });
        return result;
      } catch (error) {
        observe(invocation, { source: "bash", isError: true });
        throw error;
      }
    },
  });

  pi.on("tool_call", async (event, ctx) => {
    const { toolName, toolCallId } = event;
    const audit = start(toolName, toolCallId, ctx);
    const pending = pendingResults.get(toolCallId);
    function finish(rejection?: ReturnType<typeof block>, failure?: Audit["failure"]) {
      if (failure) audit.failure = failure;
      const id = record(audit, rejection ? "block" : "proceed");
      if (pending && pending.tool === toolName && toolName !== "bash") {
        if (pending.id) pending.ambiguous = true;
        pending.id = id;
      }
      return rejection;
    }
    try {
      const source = pi.getAllTools().find((tool) => tool.name === toolName)?.sourceInfo;
      if (toolName === "bash" && source?.path === extensionPath) return;
      if (
        supportsBuiltin(toolName) &&
        source?.source === "builtin" &&
        source.path === `builtin:${toolName}`
      ) {
        const input = action(event, ctx.cwd);
        if (input === "not_found") return finish(block(ctx, "File not found."), "not_found");
        if (input) return finish(await authorize(audit, toolName, input, ctx));
      }
    } catch {
      return finish(block(ctx, "Review or confirmation failed."), "adapter");
    }
    return finish(block(ctx, "Unsupported tool, override or ambiguous path."), "unsupported");
  });
}
