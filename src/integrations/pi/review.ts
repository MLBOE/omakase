import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { aborted } from "node:util";
import { backend, ConfigError, validKey } from "../../core/config.js";
import { instructions, paths, under } from "../../core/paths.js";
import { review } from "../../core/review.js";
import { selectTurns } from "../../core/turns.js";
import { check, type Fields } from "../../core/types.js";
import { settings } from "../../settings.js";

const fileTools = new Map([
  ["read", "read_file"],
  ["write", "write_file"],
  ["edit", "edit_file"],
  ["ls", "ls"],
  ["grep", "grep"],
  ["find", "find"],
]);
export const supportsBuiltin = (tool: string) => tool === "powershell" || fileTools.has(tool);

interface Proposal {
  tool: string;
  input: Fields;
  cwd: string;
}
interface PiEvidence {
  /** Chronological input proven by the active session, independent of persisted role labels. */
  turns: string[];
  startOmitted: boolean;
  gaps: boolean;
  rules: string[];
  privateDirs: (string | null | undefined)[];
}

type Registry = Pick<ExtensionContext["modelRegistry"], "find" | "getApiKeyAndHeaders">;

async function piBackend(registry: Registry | undefined, signal: AbortSignal) {
  const selected = settings("pi");
  if (!("piProvider" in selected)) return selected;
  const { piProvider, model, wire, preset, ca } = selected;
  const found = registry?.find(piProvider, model);
  if (!registry || !found || found.provider !== piProvider || found.id !== model || found.api !== wire)
    throw new ConfigError("pi_model");
  // Pi's public resolver has no signal parameter. A late result must never start a review.
  const auth = await Promise.race([registry.getApiKeyAndHeaders(found), aborted(signal, registry)]);
  if (!auth?.ok || !validKey(auth.apiKey)) throw new ConfigError("pi_auth");
  // Match Pi's request-time base override. Never combine Pi credentials with a file-supplied URL.
  const base = (auth.baseUrl ?? found.baseUrl)?.replace(/\/$/, "");
  if (!base?.endsWith("/v1")) throw new ConfigError("pi_model");
  const resolved = backend(wire, model, auth.apiKey, base.slice(0, -3), preset);
  if (resolved.url !== `${base}/responses`) throw new ConfigError("pi_model");
  return { ...resolved, ca };
}

export function reviewPi(
  { tool, input, cwd }: Proposal,
  { turns, startOmitted, gaps, rules, privateDirs }: PiEvidence,
  signal?: AbortSignal,
  registry?: Registry,
) {
  const shell = tool === "bash" || tool === "powershell";
  const toolName = shell ? "run_command" : fileTools.get(tool);
  check(toolName && (shell ? typeof input.command === "string" : typeof input.path === "string"));
  const { path, ...rest } = input;
  const args = shell
    ? {
        CommandLine: input.command,
        BypassSandbox: true,
        shell: tool,
        shellPath: input.shellPath,
        timeout: input.timeout,
      }
    : { ...rest, Path: path };
  // Fold case only when withholding private paths, never to grant workspace access.
  const privateKey = (path: string) =>
    process.platform === "linux" ? path : path.normalize("NFC").toLowerCase();
  const privateRoots = privateDirs.flatMap((dir) => (dir ? [privateKey(paths(cwd, dir).real)] : []));
  const withheld = (path: string) =>
    path.toLowerCase().endsWith(".jsonl") || privateRoots.some((dir) => under(privateKey(path), dir));
  const genuineTurns = turns.map((text) => ({ text }));
  return review(
    {
      action: {
        kind: shell ? "command" : tool === "write" || tool === "edit" ? "write" : "read",
        tool: toolName,
        args,
      },
      withheld,
      evidence: (limits) => ({
        cwd,
        workspaces: [cwd],
        user_turns: selectTurns(genuineTurns, limits.user).texts,
        transcript_start_omitted: startOmitted,
        transcript_gaps: gaps ? "Some user input could not be verified; restrictions unknown." : undefined,
        standing_instructions: instructions(rules, limits.instructions, withheld),
        recent_agent_actions: [],
        why_reviewed: `Pi built-in ${tool} on persistent host. No sandbox or snapshot. Only matched live user input is included. Tool effects are unknown. Ask if missing restrictions are relevant.`,
      }),
    },
    (abort) => piBackend(registry, abort),
    undefined,
    signal,
  );
}
