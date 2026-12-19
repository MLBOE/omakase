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

export function reviewPi(
  { tool, input, cwd }: Proposal,
  { turns, startOmitted, gaps, rules, privateDirs }: PiEvidence,
  signal?: AbortSignal,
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
  const privateRoots = privateDirs.flatMap((dir) => (dir ? [paths(cwd, dir).real] : []));
  const withheld = (path: string) =>
    path.toLowerCase().endsWith(".jsonl") || privateRoots.some((dir) => under(path, dir));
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
    settings,
    undefined,
    signal,
  );
}
