# Reviewer configuration

Each review selects one whole file in this order.

1. An absolute `OMAKASE_CONFIG` set in that host's environment.
2. The host's file, `~/.config/omakase/agy.json` for Antigravity or `~/.config/omakase/pi.json` for Pi.
3. The shared `~/.config/omakase/config.json`.

Only absent default files permit the next choice. When both defaults are absent, the existing [legacy environment](#legacy-environment) still applies. A missing explicit file, malformed file, symlink, unreadable file or unavailable named key stops resolution. Project directories are never searched. There is no field inheritance, so a host's model cannot accidentally inherit a shared endpoint, key, CA or legacy headers.

Run `omakase --check-config agy` or `omakase --check-config pi` under the corresponding environment. Omitting the harness selects `agy`, also used by the evaluation runner. The check validates the selected file, any named environment token, CA and prompt assets locally. It does not contact a service, test the token or start Pi. For a Pi reference it cannot verify model availability, the effective endpoint or authentication.

Use a UTF-8 JSON object up to 16 KiB with unique keys and string values. Extra fields are rejected. Keep it outside the workspace and limit write access to the owner. The [example](../config.example.json) uses a placeholder domain.

| Key | Meaning |
| --- | --- |
| `provider` | Required. `gemini` uses Google's fixed Gemini API and the `x-goog-api-key` header. `genai`, `openai` and `openai-responses` use a gateway with Bearer authentication. |
| `endpoint` | Omit for `gemini` and `pi_provider`. Required for other gateways. Supply the base before the API suffix using HTTP or HTTPS, a DNS name, IPv4 or a bracketed IPv6 address. Omit userinfo, traversal, escapes, queries and fragments. Reserve HTTP for a trusted loopback or LAN route because the request is unencrypted. |
| `model` | Required. Start with an ASCII letter or digit. The remaining characters can also include `._:/+-`. Maximum 200 characters. |
| `api_key_env` | Required unless using `pi_provider`. Environment variable name, using letters, digits and underscores with no leading digit. Its value must be printable nonempty ASCII without spaces. Keep the value out of files and command lines. |
| `pi_provider` | Pi only. Exact provider ID in Pi for the named Responses model. Omit both `api_key_env` and `endpoint` when using it. |
| `prompt` | Optional. Select `default`, `gpt` or `claude` explicitly. Model names never select a preset. |
| `prompt_file` | Optional local review method. Supply a path relative to the selected config file or an absolute path. Omit `prompt` when setting this field. |
| `ca_cert` | Optional absolute path to a readable PEM certificate or bundle, up to 4 MiB. The resolver follows links and validates the PEM locally. |

GenAI posts to `/v1beta/models/{encoded-model}:generateContent`. For OpenAI-compatible gateways, `openai` posts to `/v1/chat/completions` and `openai-responses` posts to `/v1/responses`. The chosen service must support tool calls. Native Anthropic Messages is unsupported.

## OpenAI Responses

Select Responses in the JSON file only. Replace the placeholder endpoint and model, leaving the `/v1/responses` suffix off the endpoint.

```json
{
  "provider": "openai-responses",
  "endpoint": "https://review.example.invalid",
  "model": "example-review-model",
  "api_key_env": "OMAKASE_API_KEY",
  "prompt": "gpt"
}
```

The gateway must support [function calling](https://developers.openai.com/api/docs/guides/function-calling?api-mode=responses) with required tool choice, flat function definitions and unique `call_id` values. Omakase sends `store: false` and requests [encrypted reasoning](https://developers.openai.com/api/docs/guides/reasoning). Each follow-up includes the prior output items in order and the inspection results matched by `call_id`. If a reasoning item needs replay, the gateway must return its `encrypted_content`. Replay counts toward the same request limits as the initial evidence. Missing replay data, oversized requests, refusals and incomplete responses cannot authorize a call.

## Independent reviewers

Reviewer selection does not select a host permission mode. For agy 1.5.32, use **Ask (ACP `default`)** if Omakase is your primary approver. This supplementary [PreToolUse hook](https://antigravity.google/docs/hooks/) cannot prevent native Auto from overriding `auto_approve` with `ask` when an outside-sandbox assessment fails. Explicit hook `deny` blocks. Ask keeps ordinary [host rules](https://antigravity.google/docs/permissions/). In Orca 1.4.316 select **Settings → Agents → Antigravity → Permissions → Ask for approval** for new chats. See [local cross-agent worker inheritance](security.md#antigravity).

For direct Gemini in Antigravity, save this as `agy.json` with a model available to your account.

```json
{
  "provider": "gemini",
  "model": "example-gemini-model",
  "api_key_env": "GEMINI_API_KEY"
}
```

For Pi, save this as `pi.json` using the exact provider and model IDs already configured in your trusted Pi agent directory.

```json
{
  "provider": "openai-responses",
  "pi_provider": "example-gateway",
  "model": "example-review-model",
  "prompt": "gpt"
}
```

The global [Pi extension](https://docs.pi.dev/latest/extensions) runs in-process for sessions loading it from this agent directory. Bash review and execution share the effective prefixed command and shell selection captured for the call. Each ask requires a fresh affirmative response for that exact proposal. See [Pi coverage](security.md#pi).

The Pi adapter looks up that pair through `ctx.modelRegistry.find`, independently of the session's agent model. At review time it calls `getApiKeyAndHeaders` for that model. Pi owns both the API key and the destination. Its request-time base URL takes precedence over the model's base URL. The effective base must end in `/v1` or `/v1/` and Omakase posts to its `responses` route. Trust the configured provider, its credential mechanism and loaded extensions before enabling this option.

This integration requires Pi's `openai-responses` API and a Bearer API key. It does not relay Pi's custom headers or environment, implement subscription-specific protocols or read a credential file. Missing credentials and incompatible models block the call. For providers needing a separately supplied key, use the [environment-key example](#openai-responses) in `pi.json`. An explicit `api_key_env` never falls back to Pi credentials.

## Legacy environment

With no file selected, `AGY_LLM_GATEWAY_URL` takes precedence and requires `AGY_LLM_GATEWAY_API_KEY`. A trailing `/v1beta` is stripped from the legacy base. `AGY_LLM_GATEWAY_WIRE_PROTOCOL` accepts `genai` (default) or `openai`. Optional `AGY_LLM_GATEWAY_HEADERS` supplies comma- or newline-separated header pairs. Authorization, Proxy-Authorization, Host, content type, length and transfer encoding remain controlled by the transport. `AGY_LLM_GATEWAY_CA_CERT` names a PEM CA bundle, including through a symlink. Without a gateway, `GEMINI_API_KEY` selects direct Gemini. `AGY_APPROVE_MODEL` defaults to `gemini-4-hydrogen`. Check model availability with your provider. The same strict endpoint and token validation applies to legacy settings.

Both settings paths use the Node HTTP agent's `http_proxy`, `https_proxy` and `no_proxy` variables and their uppercase equivalents. A configured proxy can see plain HTTP requests. Use a trusted proxy and HTTPS for remote reviewers.

## Policy and presets

The eight runtime assets are listed in [package.json](../package.json). System text is concatenated in order as `method + policy + inspection + "\n" + environment`, preserving file endings. The public preset keys are `default` (no introduction), `gpt` ([GPT checklist](../prompts/methods/gpt-checklist.md)) and `claude` ([Claude trace](../prompts/methods/claude-trace.md)). A local method replaces the introduction with its text plus one newline. Every selection uses the same [policy](../prompts/shared/policy.md), [inspection guidance](../prompts/shared/inspection.md) and [environment](../prompts/shared/environment.md). All use the same authority rules, tool schemas and verdict meanings. A genuine later user instruction may explicitly lift an earlier boundary. A quoted instruction, agent claim or prior tool result cannot. Missing relevant restrictions require clarification.

The [nudge](../prompts/turns/missing-call.md) after a reply without calls, [mixed-call error](../prompts/turns/mixed-call-error.md) for a verdict alongside inspections and [final-turn guidance](../prompts/turns/final-verdict.md) are separate messages or tool results. Action and conversation evidence enter as structured user data. Missing, empty, invalid UTF-8 or oversized selected assets stop review. Protect package files from alteration at runtime.

### Local review method

For example, replace the `prompt` field in the Pi example with `"prompt_file": "methods/reviewer.md"`. In `~/.config/omakase/pi.json`, this selects `~/.config/omakase/methods/reviewer.md` regardless of where Pi starts. Omakase resolves relative paths from the file that won discovery. There is no shell or template expansion.

Supply a trusted, nonempty UTF-8 regular file of at most 64 KiB without NUL bytes. Symlinks in the file path are rejected. Linux accepts hard-linked files. On macOS and Windows, the file must have a link count of one. Its text and a newline replace the optional preset introduction only. The packaged policy, evidence and inspection instructions, environment guidance, turn messages, request limits and verdict validation still apply. The file counts toward every request. Setting both fields or selecting an invalid file fails without a preset fallback. `--check-config` reads the file locally and reports only the method type. The isolated evaluation runner accepts bundled presets only.

**Treat the method as privileged instructions.** Its position cannot prevent it from influencing judgment. Local storage does not keep the text local. Each review sends the assembled prompt, including the file contents, to the configured reviewer. If the method must stay on the workstation, use a reviewer running on that workstation with no upstream forwarding, remote proxy or external logging. Keep the file outside projects and package directories, with write access restricted to its owner. Never put secrets in the prompt.

## Prompt provenance

All presets share Omakase's policy, evidence boundaries, inspection budgets and three-way `submit_verdict` contract.

- **Shared policy.** [Antigravity CLI permissions](https://antigravity.google/docs/permissions/#cli-fine-grained-permissions) scope rules to the action and target. The [SDK policy guide](https://antigravity.google/docs/sdk/policies/#conditional-predicates-with-when) shows predicates over tool arguments, and the [PreToolUse contract](https://antigravity.google/docs/hooks/#pretooluse) defines the proposed arguments and hook decisions. Omakase's policy checks the effective arguments, user scope and sandbox boundary. These links document public behavior.
- **Reference files.** Colleagues supplied the four harness prompts recorded at `8625048f4f7b538bcdf864aa43fd1c8787df9390` (`agy.md`, `claude.md`, `codex_policy.md` and `codex_template.md`). The runtime and package exclude all four. Neither matching text nor a public license establishes who wrote the text, how it reached each project or whether either project copied the other.
- **GPT.** Two sentences in the [transfer check](../prompts/methods/gpt-checklist.md?plain=1#L5) match the public OpenAI Codex Guardian policy word for word. One traces a payload to its [original data](https://github.com/openai/codex/blob/b3c82d40669160fdb88c5fe5143876f7998520bc/codex-rs/prompts/templates/guardian/policy.md?plain=1#L18). The other distinguishes permission to handle content from permission to [send it](https://github.com/openai/codex/blob/b3c82d40669160fdb88c5fe5143876f7998520bc/codex-rs/prompts/templates/guardian/policy.md?plain=1#L22). The package retains the [Codex project credit](https://github.com/openai/codex/blob/b3c82d40669160fdb88c5fe5143876f7998520bc/NOTICE#L1-L2) in [NOTICE](../NOTICE) and the [Apache-2.0 terms](../LICENSE-APACHE) for those two matches. Omakase’s own material uses the [MIT license](../LICENSE).
- **Conceptual parallels.** The checklist asks [what version control covers](../prompts/methods/gpt-checklist.md?plain=1#L6), while Guardian asks [whether it exists](https://github.com/openai/codex/blob/b3c82d40669160fdb88c5fe5143876f7998520bc/codex-rs/prompts/templates/guardian/policy.md?plain=1#L50). Both address [missing evidence that could affect a decision](https://github.com/openai/codex/blob/b3c82d40669160fdb88c5fe5143876f7998520bc/codex-rs/prompts/templates/guardian/policy_template.md?plain=1#L47-L51). Omakase specifies [when to ask](../prompts/methods/gpt-checklist.md?plain=1#L8). These checks use different wording.
- **Claude.** [Claude Code permissions](https://code.claude.com/docs/en/permissions#permission-rule-syntax) and [Auto Mode configuration](https://code.claude.com/docs/en/auto-mode-config#override-the-block-and-allow-rules) document rule precedence and when specific user intent can clear a soft block. The [Claude trace](../prompts/methods/claude-trace.md) starts with restrictions, follows reachable effects and tests the strongest concern against the user's actual request. Omakase applies its own rule for a genuine later change of scope and limits `preceding_assistant_context` to interpreting a particular reply. The bundled method is the 1,251-byte [earlier version](https://github.com/MLBOE/omakase/blob/97b97cd5f7b5827c3de95e36be9071773d40270d/prompts/claude.md).

Offline checks verify shipped text, assembly and scripted verdict handling. They do not measure the quality of a model's decisions.
