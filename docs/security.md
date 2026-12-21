# Coverage, evidence and privacy

The host owns execution. Omakase sends evidence to a configured reviewer and never runs an inspection shell. Neither the model nor a preflight check can guarantee safety. Other extensions, hooks, concurrent writes or changes between review and execution can affect what actually happens. An incorrect grant can run code with your privileges.

## Antigravity

Only registered matching calls reach the hook. A sandboxed command with absent, null or false `BypassSandbox` and unknown tools receive `allow`, which defers to agy. Ordinary reads anywhere and ordinary writes below a trusted workspace or conversation artifact root receive `auto_approve` without inference. Both raw and resolved write paths must be in scope. Home, its ancestors and hidden home workspaces do not establish trusted write roots. Credential-like names, startup and customization files, instructions and their discovered targets, the package, selected config, hard links and special files are excluded from shortcuts. The shortcuts cannot enforce a prose restriction. The main agent remains responsible for following instructions.

The model can approve, ask or deny. The adapter returns `auto_approve`, `force_ask` or `deny` respectively. Most technical failures yield `force_ask`. For reviewed commands and writes, failure after inspection starts or two completed empty responses without retries yields a technical `deny` with no verdict. Narrow the proposal or fix the reviewer and retry. A native prompt may be answered by an orchestrator. Agy 1.5.32 in a headless fixture still applied native checks after approval, and a nonzero hook exit discarded even a printed denial. Keep a 60-second host timeout and monitor registration.

The adapter reads at most the last 4 MiB of transcript. It selects genuine user turns and recent tool arguments with completion status, excluding unconfirmed siblings of the current proposal. A nearby whole assistant message may identify what a reply refers to. It cannot authorize work. Agent-relayed tasks are distinguished from retained root owner turns. Partial or missing roots leave restrictions unknown. Overlapping or incomplete histories may leave execution unconfirmed.

Instructions are discovered on resolved workspace, cwd and target ancestor chains. Project `AGENTS.md` files receive budget first, then `GEMINI.md`, then the global `~/.gemini/GEMINI.md`. Linked files are deduplicated by resolved path. Unreadable or omitted sources are marked. Scripts can reach other paths whose rules need separate inspection.

## Pi

The adapter checks built-in provenance for PowerShell, read, write, edit, ls, grep and find. It registers Bash and captures the prefix and configured shell once per call. The standard executor receives those same settings and effective command. Unknown tools and overrides it sees are blocked. It resolves Pi path syntax, including file URLs, and blocks missing reads to avoid alternate spellings. Direct user shell shortcuts, extension internals and calls bypassing the event are outside coverage.

Pi's interactive input must match an unchanged text-only user message on the active branch. This includes CLI print prompts. Source is a Pi assertion. Restored, injected, RPC, expanded or unmatched messages cannot establish authority. The adapter rereads context paths supplied by Pi. It sends no session history of tool output, images or assistant messages. It also withholds resolved session directories, JSONL files and the Pi agent directory’s `models.json` and `auth.json` during inspection.

Only approval passes automatically. Each ask needs an explicit true response to that proposal within the host's 60-second dialog timeout. RPC clients must match the `extension_ui_request` ID in `extension_ui_response` and return boolean `confirmed: true`. The dialog shows the reviewer's reason and the proposal. Long write or edit text uses a marked preview of the exact invocation. Other oversized proposals, headless asks, unavailable UI, cancellation, denial and review failure block the call. Other extensions can change inputs or execute independently. Use a trusted host and extension set.

## Both hosts

The provider may receive the proposed arguments, cwd, roots, selected user text, standing instructions, filenames, requested listings and file contents. **Inspection can reach outside the workspace.** Reads use Linux descriptor-relative traversal with identity and regular-file checks, withholding credential-looking names and special files. Ordinary hard links can be inspected. The path checks cannot recognize all secrets, including contents copied or hard-linked to an ordinary name. Logging restrictions do not sanitize provider requests. Choose the endpoint and access privileges accordingly.

Agy writes best-effort JSON lines to `$XDG_STATE_HOME/agy-approve-for-me/decisions.jsonl` (default state root `~/.local/state`) or `AGY_APPROVE_LOG`. Receipts include routing, decision, timing and available counters, identifiers and digests. They can include a fixed configuration error code or the most recent reviewer HTTP status. They omit arguments, contents and reviewer reasons. Host output can still contain the reason. The hook creates the log with owner-only permissions and also accepts an existing owner-controlled 0640 log. Rotate logs separately.
