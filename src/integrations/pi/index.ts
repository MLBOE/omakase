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
  // A persisted role=user alone is ambiguous. Match live input to the actual message object
  // that Pi appends after message_end. Re-check branch membership on every call.
  let lifetime = new AbortController();
  let witnessed = new WeakMap<object, string>();
  let pending: string | undefined;
  let instructions: string[] = [];
  function resetSession() {
    lifetime.abort();
    witnessed = new WeakMap();
    pending = undefined;
    instructions = [];
  }
  pi.on("session_shutdown", resetSession);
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

  async function authorize(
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
      if (!ctx.hasUI) return block(ctx, "Cannot obtain explicit confirmation.");

      const details = visible(JSON.stringify(proposal));
      const reason = shorten(visible(result.reason), 500);
      const previewBudget = 4096 - chars(reason) - 2;
      const truncated = chars(details) > previewBudget;
      if (truncated && tool !== "write" && tool !== "edit")
        return block(ctx, "Cannot display the complete proposal for confirmation.");
      const marker = "Preview shortened. Confirmation applies to this call's full file proposal.\n";
      const preview = truncated ? marker + shorten(details, previewBudget - chars(marker)) : details;
      const confirmed = await ctx.ui.confirm(
        "Omakase requires permission for this call",
        `${reason}\n\n${preview}`,
        {
          signal,
          timeout: 60000,
        },
      );
      if (confirmed !== true || signal.aborted) return block(ctx, "Permission was not granted.");
    } catch {
      return block(ctx, "Review or confirmation failed.");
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
      const rejection = await authorize("bash", { ...input, shellPath }, ctx, signal);
      if (rejection) throw Error(rejection.reason);
      if (signal?.aborted || ctx.signal?.aborted || sessionSignal.aborted)
        throw Error(block(ctx, "Cancelled.").reason);
      return createBashToolDefinition(ctx.cwd, { shellPath }).execute(id, input, signal, onUpdate, ctx);
    },
  });

  pi.on("tool_call", (event, ctx) => {
    const { toolName } = event;
    try {
      const source = pi.getAllTools().find((tool) => tool.name === toolName)?.sourceInfo;
      if (toolName === "bash" && source?.path === extensionPath) return;
      if (
        supportsBuiltin(toolName) &&
        source?.source === "builtin" &&
        source.path === `builtin:${toolName}`
      ) {
        const input = action(event, ctx.cwd);
        if (input === "not_found") return block(ctx, "File not found.");
        if (input) return authorize(toolName, input, ctx);
      }
    } catch {
      return block(ctx, "Review or confirmation failed.");
    }
    return block(ctx, "Unsupported tool, override or ambiguous path.");
  });
}
