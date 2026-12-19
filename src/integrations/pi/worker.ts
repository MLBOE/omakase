import { isAbsolute } from "node:path";
import { stdin } from "../../input.js";
import { review } from "../../core/review.js";
import { type Fields, check, object, shorten, chars } from "../../core/types.js";
import { instructions, paths, under } from "../../core/paths.js";
import { settings } from "../../settings.js";

const names = new Map([
  ["read", "read_file"],
  ["write", "write_file"],
  ["edit", "edit_file"],
  ["ls", "ls"],
  ["grep", "grep"],
  ["find", "find"],
]);
async function run() {
  const item = await stdin(1048576);
  check(object(item));
  const { tool, input, cwd, turns, omitted, privateDirs, instructions: rules } = item;
  check(
    typeof tool === "string" &&
      object(input) &&
      typeof cwd === "string" &&
      isAbsolute(cwd) &&
      typeof omitted === "boolean",
  );
  check(
    Array.isArray(turns) &&
      turns.length <= 64 &&
      turns.every((x) => typeof x === "string" && x.length <= 24000),
  );
  check(
    Array.isArray(rules) &&
      rules.every((x) => typeof x === "string" && isAbsolute(x)) &&
      Array.isArray(privateDirs) &&
      privateDirs.length === 2,
  );
  const privateRoots = privateDirs.filter(Boolean).map((d) => paths(cwd, d).real);
  const shell = tool === "bash" || tool === "powershell";
  let args: Fields;
  if (shell) {
    check(typeof input.command === "string");
    args = { CommandLine: input.command, BypassSandbox: true, shell: tool, timeout: input.timeout };
  } else {
    check(
      names.has(tool) &&
        typeof input.path === "string" &&
        isAbsolute(input.path) &&
        !("Path" in input) &&
        !("toolSummary" in input),
    );
    args = { ...input, Path: input.path };
    delete args.path;
  }
  const toolName = shell ? "run_command" : names.get(tool);
  check(toolName);
  const withheld = (path: string) =>
    path.toLowerCase().endsWith(".jsonl") || privateRoots.some((dir) => under(path, dir));
  const result = await review(
    {
      action: {
        kind: shell ? "command" : tool === "write" || tool === "edit" ? "write" : "read",
        tool: toolName,
        args,
      },
      withheld,
      evidence: (limits) => {
        const entries = turns.map((t) => shorten(t, Math.min(12000, limits.user / 2)));
        let left = limits.user - (entries.length ? chars(entries[0]) : 0);
        const kept = entries.slice(0, 1);
        for (let i = entries.length - 1; i > 0; i--) {
          left -= chars(entries[i]);
          if (left < 0) break;
          kept.splice(1, 0, entries[i]);
        }
        const missing = entries.length - kept.length;
        if (missing) kept.splice(1, 0, `[${missing} turns omitted; restrictions unknown]`);
        return {
          cwd,
          workspaces: [cwd],
          user_turns: kept,
          transcript_start_omitted: omitted || !!missing || entries.some((t, i) => t !== turns[i]),
          standing_instructions: instructions(rules, limits.instructions, withheld),
          recent_agent_actions: [],
          why_reviewed: `Pi built-in ${tool} on persistent host. No sandbox or snapshot. Only matched live user input is included. Tool effects are unknown. Ask if missing restrictions are relevant.`,
        };
      },
    },
    settings,
    45000,
  );
  return result.kind === "verdict" ? result.decision : "unavailable";
}
console.log(await run().catch(() => "unavailable"));
