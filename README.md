# Omakase

Omakase reviews proposed tool calls for **Antigravity CLI** and **Pi**. It asks a separate model whether the specific action fits the user's instructions. For example, permission to prepare a patch may cover editing a source file while leaving publication unresolved. The host still owns execution.

| Host | Entry point | Coverage |
| --- | --- | --- |
| Antigravity CLI (agy) | `agy_approve_for_me.py` as a `PreToolUse` command | Host commands and sensitive file operations, with the existing path shortcuts below |
| [Pi](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md) | `omakase.ts` as a `tool_call` extension | Every recognized core tool delivered to the extension, including Bash |

**Trust the reviewer with your data before enabling it.** The model receives real arguments, selected conversation context and potentially local file contents. An incorrect approval can run code with your permissions. Keep OS isolation, project trust and least-privilege credentials in place. A model can misunderstand authority, miss an indirect effect or be influenced by hostile content.

## Install and upgrade

Use Linux with `/usr/bin/python3` (tested with CPython 3.12.3, standard library only). For Pi we tested `@earendil-works/pi-coding-agent@1.10.0` with Node 22.22.0 on Linux x64. That release requires Node 22.19.0 or later. macOS is unverified and Windows is unsupported.

```sh
git clone https://github.com/MLBOE/omakase.git "$HOME/.local/share/omakase"
cd "$HOME/.local/share/omakase"
```

Keep the installation and config outside untrusted projects. Existing agy users can keep their hook name, absolute command, logging location and environment. The Python file still works alone, including all three embedded presets. To add Pi, install **both files from the same revision side by side**. Pi resolves the Python file relative to the extension. Copying only the TypeScript file will block calls. Restart Pi after updates. No Python package, global npm install or running service is required.

## Choose a reviewer

Place a regular UTF-8 JSON file at `~/.config/omakase/config.json`, or set `OMAKASE_CONFIG` to an absolute filename. To start from [config.example.json](config.example.json) without overwriting an existing file, run the following from the checkout.

```sh
mkdir -p "$HOME/.config/omakase"
cp -n config.example.json "$HOME/.config/omakase/config.json"
```

Replace the example domain and model with values for a trusted service. Set the named secret in the launching environment through your secret manager. Keep credentials out of files, prompts, endpoints and command lines. The review model must support tool calls with the selected wire format.

| Field | Accepted values |
| --- | --- |
| `provider` | `gemini` uses Google's fixed Gemini API with `x-goog-api-key`. `genai` uses a Gemini-format gateway with Bearer auth. `openai` uses OpenAI-compatible Chat Completions with Bearer auth. |
| `endpoint` | Required for gateways, forbidden for `gemini`. Give the HTTPS base before the API suffix, e.g. `https://review.example.invalid`. Simple hostnames and paths only, no credentials, query or fragment. HTTP is allowed only for `127.0.0.1` test stubs. |
| `model` | Required provider model ID, 1–200 ASCII characters, beginning with a letter or digit. Subsequent characters may also include `._:/+-`. |
| `api_key_env` | Required environment variable name, e.g. `OMAKASE_API_KEY`. Its value must be a nonempty printable ASCII token without spaces. |
| `prompt` | Optional `default`, `gpt` or `claude`. No automatic selection by model name. |

The **default** preserves the existing reviewer prompt. The original **gpt** instructions add an operation-by-operation checklist. **claude** adds a structured trace from inputs to effects and tests a possible scope conflict. All share authorization rules, evidence limits and the exact same verdict contract. The preset changes neither authentication nor protocol. A Claude-family model needs a compatible gateway. Native Anthropic Messages, OpenAI Responses and host account sign-in are unsupported.

The explicit file takes precedence over the default file. Either file replaces **all** legacy backend settings, including extra headers, model and CA. There is no project-local discovery. Missing explicit files, duplicate keys, unknown fields, invalid values, symlinks, files over 16 KiB and missing keys fail review without trying another endpoint. Check resolution locally without sending a request or printing credentials.

```sh
/usr/bin/python3 -I agy_approve_for_me.py --check-config
```

With neither an explicit path nor a default file, both adapters use the old environment settings. `AGY_LLM_GATEWAY_URL` takes priority and requires `AGY_LLM_GATEWAY_API_KEY`. `AGY_LLM_GATEWAY_WIRE_PROTOCOL` defaults to `genai`. Optional `AGY_LLM_GATEWAY_HEADERS` accepts comma- or newline-separated header pairs and `AGY_LLM_GATEWAY_CA_CERT` selects a CA bundle. Without a gateway, `GEMINI_API_KEY` selects direct Gemini. `AGY_APPROVE_MODEL` defaults to the legacy ID `gemini-4-hydrogen`. Actual model availability depends on your service.

GenAI posts to `/v1beta/models/{model}:generateContent` and OpenAI-compatible gateways to `/v1/chat/completions`. Only legacy gateway settings strip a trailing `/v1beta`. Use trusted HTTPS URLs even when legacy settings accept other schemes. Redirects are refused.

## Antigravity CLI

Merge this entry into `~/.gemini/config/hooks.json`. Replace the example installation directory with your absolute path. The matcher includes older file-tool aliases. Check registration with `/hooks` in agy.

```json
{
  "agy-approve-for-me": {
    "PreToolUse": [{
      "matcher": "run_command|read_file|write_file|edit_file|write_to_file|create_file|replace_file_content|multi_replace_file_content",
      "hooks": [{
        "type": "command",
        "command": "/usr/bin/python3 -I /opt/omakase/agy_approve_for_me.py",
        "timeout": 60
      }]
    }]
  }
}
```

For the agy 1.5.25 sandbox workflow, use `"enableTerminalSandbox": true` and `"toolPermission": "proceed-in-sandbox"` in `~/.gemini/antigravity-cli/settings.json`. This example exercises the entry point without running a command or contacting the reviewer.

```sh
printf '%s\n' '{"toolCall":{"name":"run_command","args":{"CommandLine":"pwd","BypassSandbox":false}}}' | /usr/bin/python3 -I agy_approve_for_me.py
```

- `allow` leaves policy to agy for sandboxed commands (absent, null or false bypass flag) and unrelated tool types.
- Ordinary reads anywhere and ordinary writes inside trusted workspace or conversation artifact roots receive `auto_approve` without a model request. Path checks cover lexical and resolved paths, credential-like names, instructions and their known aliases, startup and customization files, hard links, broken links and special files. Home, ancestors of home and hidden home roots are excluded as workspace write roots. The hook, installed Pi adapter and selected configuration stay reviewed.
- **Fast paths ignore natural-language restrictions and file contents.** The main agent owns compliance there. A sensitive file with an ordinary name may qualify. Path checks cannot freeze the filesystem until the host opens the target.
- Other covered calls go to the reviewer. Approval yields `auto_approve`, uncertainty yields `force_ask` for fresh permission, and denial yields `deny`. The host or its client answers confirmation requests.
- Errors normally yield `force_ask`. Host commands and write tools receive a retryable technical `deny` after two successful empty replies or a failure after inspection began. A technical stop carries no policy verdict.

## Pi

With the pinned Pi CLI installed locally, run from your target workspace. This example uses a dedicated npm prefix and enables only the specified extension.

```sh
prefix="$HOME/.local/share/omakase-pi"
npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund @earendil-works/pi-coding-agent@1.10.0
"$prefix/node_modules/.bin/pi" --no-extensions -e "$HOME/.local/share/omakase/omakase.ts"
```

Pi still needs its own agent model. Try asking it to read a README. A core `read` call is reviewed even inside the workspace. For print mode, append `--no-session -p 'Use ls to list the current directory.'`. Check stderr and tool results for blocks. A blocked tool does not guarantee a nonzero process exit.

Pi validates arguments before `tool_call`. Omakase checks the tool's `sourceInfo` and blocks custom tools, overrides and unsupported calls it sees. Unknown tools or invalid arguments can fail inside Pi before the event. Pi's `bash` and `powershell` run on the host. Omakase registers a `bash` tool that takes the configured command prefix at the start of each call and passes the same prefixed command to the reviewer and Pi's standard Bash executor. Custom Bash shell paths are unsupported. `write` creates parents and overwrites, `edit` applies replacements to the original file, `read` reads a file, `ls` lists names, `find` searches paths and `grep` searches contents. The adapter resolves Pi path syntax and blocks a missing read target because Pi may try alternate spellings.

Only approval passes automatically. For an `ask`, the TUI or RPC client must explicitly confirm the displayed proposal within 60 seconds. An RPC client must handle `extension_ui_request` and reply with `extension_ui_response` and boolean `confirmed: true`. Print and JSON modes have no confirmation UI. Unavailable UI, cancellation, proposals over 4,096 characters for confirmation, denial, invalid reviewer output and backend failures all block. Rejected calls return a tool error. Headless blocks also write a fixed diagnostic to stderr.

The extension is a preflight check. Other extensions can change inputs, run code directly or override behavior, and parallel siblings can execute before their effects are visible to each other. Load only trusted extensions. Direct user shell shortcuts, extension internals and calls that bypass `tool_call` are outside coverage.

## How review works and what leaves the machine

The adapter supplies the proposed action, working directory, roots and bounded evidence to the Python reviewer. The reviewer can request `view_file` or `list_dir`, then must call `submit_verdict` with `decision` (`approve`, `ask`, `deny`), boolean `file_read_error` (true only with ask) and a reason. The reviewer never runs the proposed command. The policy checks targets, recipients, payloads and restrictions. Agent claims, quoted instructions and tool results cannot grant permission.

- **agy** reads up to the last 4 MiB of transcript locally. Requests can include selected user turns, preceding assistant prose to interpret replies, recent tool arguments and completion evidence, delegation scope and available root user turns, workspace and artifact paths, and applicable ancestor and global `AGENTS.md` / `GEMINI.md` instructions. Optional read-only native metadata helps distinguish earlier completed actions from siblings and retries. Missing history limits attribution.
- **Pi** matches live `input` events marked `interactive` to unchanged text-only `message_end` objects still on `getBranch()`. This includes ordinary CLI print prompts. Pi's source is a host assertion, not proof of a human author. Stored user roles alone cannot distinguish `sendUserMessage` from human input. RPC, extension, unmatched, expanded, restored and oversized input is omitted and missing user history flagged. No assistant messages, summaries, tool results, images or session transcript are forwarded as history. Omakase rereads the context file paths Pi supplied at `before_agent_start`. The adapter uses fixed executable arguments and a JSON stdin pipe capped at 1 MiB, with a 50-second process timeout and 1 KiB output limit.
- **Both** fit user turns and instructions to about 24,000 characters each. agy additionally budgets 16,000 for assistant context and 32,000 for recent actions. Oversized writes can be paged as proposed text up to 512 Ki characters. Commands are never paged. The inline action limit is 64,000 characters.
- **Inspection can reach outside the workspace.** The configured reviewer may receive directory names, local paths and regular UTF-8 file contents. Credential-looking paths and special files are withheld. Pi also withholds session directories and JSONL files. These checks cannot recognize every secret, alias or transcript. Arguments, instructions, inspection results and user text may contain confidential data. Log redaction does not sanitize outgoing requests.
- Each review has 45 seconds, four model turns, up to eight inspections per batch and twelve overall. Inspection results share 128 KiB, each request is capped at 192 KiB and all attempts together at 512 KiB. Context may be shortened with markers. A transient request can retry once with sufficient time and bytes left.

### Reviewed file reuse

agy can retain the path and digest of a fully shown, approved complete write in private per-conversation state. A subsequent file review may receive a notice after verifying the current bytes. Another read can request the contents. Host commands always inspect afresh. Approval does not establish execution. Pi uses no reuse state.

agy writes decision metadata to `${XDG_STATE_HOME:-~/.local/state}/agy-approve-for-me/decisions.jsonl` by default, configurable via `AGY_APPROVE_LOG`. Logs can contain paths, redacted command and reason text, request sizes, timing, inspection metadata, verdicts and failure categories. Protect them as private. Pi emits a fixed decision token to the extension and creates no Omakase decision log. The host and provider may retain their own records.

## Verification

Run from the checkout. The Python suite needs loopback sockets and Bubblewrap for isolated fixtures. The Pi suite loads the extension in the pinned SDK and CLI with an in-memory faux agent provider, synthetic files, isolated home and loopback reviewer. These tests exercise control flow, including actual print and RPC behavior. They do not measure real-model judgment, live agy registration or an interactive TUI session.

```sh
D=$(mktemp -d)
mkdir -p "$D/home" "$D/tests"
env -i PATH=/usr/bin:/bin HOME="$D/home" /usr/bin/python3 -m unittest discover -s tests
npm install --prefix "$D" --ignore-scripts --no-audit --no-fund @earendil-works/pi-coding-agent@1.10.0 node-linux-x64@22.22.0 typescript@7.1.2 @types/node@26.6.12 @biomejs/biome@2.6.11
cp agy_approve_for_me.py omakase.ts "$D/"
cp tests/pi.test.mjs "$D/tests/"
(
  cd "$D" || exit 1
  export PATH="$D/node_modules/node-linux-x64/bin:/usr/bin:/bin"
  ./node_modules/.bin/biome lint omakase.ts tests/pi.test.mjs
  ./node_modules/.bin/tsc --noEmit --strict --types node --skipLibCheck --target es2023 --module esnext --moduleResolution bundler omakase.ts
  env -i PATH="$PATH" HOME="$D/home" TMPDIR="$D" timeout 65 node --test tests/pi.test.mjs
)
```

## Adding a harness

Keep hook registration, tool semantics, provenance and enforcement in the adapter. Supply bounded evidence to `model_review` and reuse its transport, inspection budgets and verdict parser. Never infer sandboxing from a tool name. Test approvals, refusals, absent UI and backend failures through the host's actual execution path. Claude Code is a possible future adapter only.

## Attribution and license

[MIT](LICENSE). This independent project retains the original agy 1.5.25 reference constants and regression hashes in the standalone hook and tests. The existing policy adapts that inspection loop for persistent hosts and incorporates authorization concepts from Codex Guardian and Claude Code Auto. The GPT and Claude review strategies added here are original instructions. No vendor affiliation is implied.
