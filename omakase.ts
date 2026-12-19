// Pi 1.10.0 extension. Only the reviewer may turn a built-in call into an automatic grant.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
    getAgentDir,
    type ExtensionAPI,
    type ExtensionContext,
    type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";

const hook = fileURLToPath(new URL("./agy_approve_for_me.py", import.meta.url));
const builtins = new Set(["bash", "powershell", "read", "write", "edit", "grep", "find", "ls"]);

function review(data: string, signal?: AbortSignal): Promise<string> {
    if (Buffer.byteLength(data) > 1024 * 1024) throw Error("oversized review");
    return new Promise((accept, reject) => {
        const child = execFile(
            "/usr/bin/python3",
            ["-I", hook, "--pi"],
            { signal, timeout: 50000, killSignal: "SIGKILL", maxBuffer: 1024 },
            (error, stdout) => (error ? reject(error) : accept(stdout)),
        );
        child.stdin?.on("error", reject);
        child.stdin?.end(data);
    });
}

// Pi resolves relative paths lexically, strips one @, expands ~/ and accepts file URLs.
// Don't let Python's different symlink/.. and ~user rules select the review target.
function action(pi: ExtensionAPI, event: ToolCallEvent, cwd: string) {
    const { toolName: tool, input } = event;
    const source = pi.getAllTools().find((t) => t.name === tool)?.sourceInfo;
    if (!builtins.has(tool) || source?.source !== "builtin" || source.path !== `builtin:${tool}`) return;
    if (tool === "bash" || tool === "powershell") {
        const settings = pi.getSettings();
        if (tool === "bash" && settings.shellPath) return;
        const prefix = tool === "bash" && settings.shellCommandPrefix;
        return { ...input, command: prefix ? `${prefix}\n${input.command}` : input.command };
    }
    if ("Path" in input || "toolSummary" in input) return;
    const rawPath = "path" in input ? input.path : undefined;
    if (rawPath !== undefined && typeof rawPath !== "string") return;
    let path = (rawPath || ".").replace(/^@/, "").replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
    if (path === "~" || path.startsWith("~/")) path = homedir() + path.slice(1);
    if (path.startsWith("file://")) path = fileURLToPath(path);
    path = resolve(cwd, path);
    // read may try alternate Unicode spellings of a missing file. Never approve a guessed path.
    if (tool === "read" && !existsSync(path)) return;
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
    let witnessed = new WeakMap<object, string>();
    let pending: string | undefined;
    let instructions: string[] = [];
    pi.on("session_start", () => {
        witnessed = new WeakMap();
        pending = undefined;
        instructions = [];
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

    pi.on("tool_call", async (event, ctx) => {
        try {
            const input = action(pi, event, ctx.cwd);
            if (!input) return block(ctx, "Unsupported tool, override, shell or ambiguous path.");
            const turns: string[] = [];
            let omitted = false;
            let remaining = 48000;
            const session = ctx.sessionManager;
            for (const entry of session.getBranch().reverse()) {
                if (entry.type !== "message" || entry.message.role !== "user") continue;
                const text = witnessed.get(entry.message);
                if (!text || text.length > remaining || turns.length >= 64) {
                    omitted = true;
                    continue;
                }
                remaining -= text.length;
                turns.unshift(text);
            }
            const proposal = { tool: event.toolName, input, cwd: ctx.cwd };
            const result = await review(
                JSON.stringify({
                    ...proposal,
                    turns,
                    omitted,
                    instructions,
                    privateDirs: [session.getSessionDir(), resolve(getAgentDir(), "sessions")],
                }),
                ctx.signal,
            );
            if (ctx.signal?.aborted) return block(ctx, "Cancelled.");
            if (result === "auto_approve\n") return;
            if (result === "deny\n") return block(ctx, "Reviewer denied permission.");
            if (result !== "force_ask\n")
                return block(ctx, "Review unavailable or incomplete. Check reviewer configuration.");
            // Escape terminal direction controls that could visually reorder the proposed command.
            const details = JSON.stringify(proposal).replace(
                /[\u0080-\u009f\u202a-\u202e\u2066-\u2069]/g,
                (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
            );
            if (!ctx.hasUI || details.length > 4096)
                return block(ctx, "Cannot obtain explicit confirmation.");
            const confirmed = await ctx.ui.confirm("Omakase requires permission for this call", details, {
                signal: ctx.signal,
                timeout: 60000,
            });
            if (confirmed !== true || ctx.signal?.aborted) return block(ctx, "Permission was not granted.");
        } catch {
            return block(ctx, "Review or confirmation failed.");
        }
    });
}
