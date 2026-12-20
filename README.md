# Omakase

Omakase gives a coding agent a second opinion before it acts. A separate model checks the proposed tool call against your instructions. Permission to prepare a patch, for example, can cover a local edit while leaving a push to a shared branch unresolved.

| Host | What Omakase reviews | What happens next |
| --- | --- | --- |
| Antigravity CLI (agy) | Commands that bypass the sandbox, sensitive file operations and writes outside trusted roots. Ordinary reads and eligible local writes take a path shortcut. | The hook can block or ask. Native permission checks still apply after approval or deferral. |
| Pi | Recognized built-in calls delivered to the extension, including Bash, reads and writes. | Approval lets the tool proceed. An ask requires a fresh affirmative TUI or RPC response. Denials and review failures block. |

**Choose a reviewer you trust with your data.** Requests can include command arguments, conversation excerpts, instructions, paths and file contents from outside the project. Models can make mistakes. Keep OS isolation, workspace trust and least-privilege credentials in place. Read [coverage and privacy](docs/security.md) before enabling either integration.

## Install and check once

Use Linux with Node.js 22.21+ (within Node 22) or 24.5+. The tested combination is Linux x64, Node 22.22.0, agy 1.5.32 and Pi 1.10.0. Build a local tarball from a trusted source checkout. No registry release is assumed.

```sh
npm ci --ignore-scripts
archive=$(npm pack --silent)
prefix="$HOME/.local/share/omakase"
npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund "$PWD/$archive"
package="$prefix/node_modules/@mlboe/omakase"
```

Create a regular UTF-8 file at `~/.config/omakase/config.json` using [config.example.json](config.example.json) as a template. Replace the example endpoint and model before saving. Set the named key through your secret manager in the environment that starts the host. If you already use a supported gateway environment, a config file is optional and overrides all legacy settings. See [configuration and prompts](docs/configuration.md).

For an OpenAI-compatible gateway, choose `"provider": "openai"` for Chat Completions or `"provider": "openai-responses"` for [stateless Responses](docs/configuration.md#openai-responses). Supply the gateway base URL without `/v1`. Both adapters use the selected protocol.

```sh
node "$package/dist/integrations/agy/bin.js" --check-config
```

A successful check loads the selected settings and prompt assets locally. It sends no request and cannot test credentials or model support.

## Antigravity CLI

Merge this entry into `~/.gemini/config/hooks.json`, preserving your other hooks. Replace both example paths with the absolute paths from `command -v node` and `printf '%s\n' "$package"`. Use a stable installation outside your project. Keep that exact Node executable available when upgrading your runtime. Keep the **60-second host timeout** for the 45-second review.

```json
{
  "omakase": {
    "PreToolUse": [{
      "matcher": "run_command|read_file|write_file|edit_file|write_to_file|create_file|replace_file_content|multi_replace_file_content",
      "hooks": [{
        "type": "command",
        "command": "/opt/node/bin/node /opt/omakase/node_modules/@mlboe/omakase/dist/integrations/agy/bin.js",
        "timeout": 60
      }]
    }]
  }
}
```

Restart agy and check `/hooks`. **The native host can fail open.** If the hook cannot start, times out, prints invalid JSON or exits nonzero, agy can continue under native policy alone. A valid Omakase technical stop is a hook decision. Native prompts and denials remain possible even after Omakase approves.

## Pi

With Pi 1.10.0 and an agent model configured, load the installed package directory in the same shell.

```sh
pi --no-extensions -e "$package"
```

Ask Pi to read a README. A built-in read goes through review even in the workspace. Print mode has no confirmation UI. Check tool errors and stderr because Pi can exit successfully after a blocked call. Load only trusted extensions. The package supplies a Pi extension and uses Pi's standard Bash executor with the reviewed prefix and configured shell.

For upgrades, see [cutover and rollback](docs/operations.md). For development, see [architecture and isolated verification](docs/development.md).
