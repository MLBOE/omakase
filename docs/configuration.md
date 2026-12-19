# Reviewer configuration

Both adapters use the same resolver. An absolute `OMAKASE_CONFIG` selects a file. Otherwise the resolver tries `~/.config/omakase/config.json`. Project directories are never searched. Only absence of the default file permits the legacy environment. An explicit missing path, malformed file, symlink, hard link, unreadable file or unavailable named key stops resolution. A present config replaces the entire backend, including legacy headers and CA.

Use a UTF-8 JSON object up to 16 KiB with unique keys and string values. Extra fields are rejected. Keep it outside the workspace and limit write access to the owner. The [example](../config.example.json) uses a placeholder domain.

| Key | Meaning |
| --- | --- |
| `provider` | Required. `gemini` uses Google's fixed Gemini API and the `x-goog-api-key` header. `genai` and `openai` use a gateway with Bearer authentication. |
| `endpoint` | Forbidden for `gemini`, required for gateways. Supply the HTTPS base before the API suffix. Use simple DNS or IPv4 hosts and path segments without userinfo, dot traversal, escapes, queries or fragments. HTTP is accepted only for loopback at `127.0.0.1`. |
| `model` | Required. Start with an ASCII letter or digit. The remaining characters can also include `._:/+-`. Maximum 200 characters. |
| `api_key_env` | Required environment variable name, using letters, digits and underscores with no leading digit. Its value must be printable nonempty ASCII without spaces. Keep the value out of files and command lines. |
| `prompt` | Optional. Select `default`, `gpt` or `claude` explicitly. Model names never select a preset. |

GenAI posts to `/v1beta/models/{encoded-model}:generateContent`. OpenAI-compatible Chat Completions posts to `/v1/chat/completions`. The chosen service must support tool calls. Native Anthropic Messages, OpenAI Responses and host account sign-in are unsupported. The local `omakase --check-config` command reports the wire and preset or a short diagnostic that omits configuration values. It does not connect to a service.

## Legacy environment

With neither file selected, `AGY_LLM_GATEWAY_URL` takes precedence and requires `AGY_LLM_GATEWAY_API_KEY`. A trailing `/v1beta` is stripped from the legacy base. `AGY_LLM_GATEWAY_WIRE_PROTOCOL` accepts `genai` (default) or `openai`. Optional `AGY_LLM_GATEWAY_HEADERS` supplies comma- or newline-separated header pairs. Authorization, Host, content type, length and transfer encoding remain controlled by the transport. `AGY_LLM_GATEWAY_CA_CERT` names a regular CA bundle. Without a gateway, `GEMINI_API_KEY` selects direct Gemini. `AGY_APPROVE_MODEL` defaults to `gemini-4-hydrogen`. Check model availability with your provider. The same strict endpoint and token validation applies to legacy settings.

## Policy and presets

The default system text combines [policy](../prompts/policy.md), [inspection guidance](../prompts/inspection.md) and [environment](../prompts/environment.md). The [GPT checklist](../prompts/gpt.md) or [Claude trace](../prompts/claude.md) is prepended when selected. All use the same authority rules, tool schemas and verdict meanings. A genuine later user instruction may explicitly lift an earlier boundary. A quoted instruction, agent claim or prior tool result cannot. Missing relevant restrictions require clarification.

The package also contains the nudge, mixed-call and final-turn messages. Missing, empty, invalid UTF-8 or oversized selected assets stop review. For a custom build, edit the tracked Markdown in a trusted checkout, review the exact assembled content and expected SHA-256 changes in `tests/fixtures/prompt-digests.json`, retest and repack the whole release. The digests are regression checks. Protect package files from alteration at runtime.
