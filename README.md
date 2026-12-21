# Omakase

Omakase gives a coding agent a second opinion before it acts. A separate model checks the proposed tool call against your instructions. Permission to prepare a patch, for example, can cover a local edit while leaving a push to a shared branch unresolved.

| Host | What Omakase reviews | What happens next |
| --- | --- | --- |
| Antigravity CLI (agy) | Commands that bypass the sandbox, sensitive file operations and writes outside trusted roots. On Linux, ordinary reads and eligible local writes take a path shortcut. | The hook can block or ask. Native permission checks still apply after approval or deferral. |
| Pi | Recognized built-in calls delivered to the extension, including Bash, reads and writes. | Approval lets the tool proceed. An ask requires a fresh affirmative TUI or RPC response. Denials and review failures block. |

**Choose a reviewer you trust with your data.** Requests can include command arguments, conversation excerpts, instructions, paths and file contents from outside the project. Models can make mistakes. Keep OS isolation, workspace trust and least-privilege credentials in place. Read [coverage and privacy](docs/security.md) before enabling either integration.

## Install and check once

Use Node.js 22.21+ (within Node 22) or 24.5+. Linux x64 is the reference host for agy 1.5.32 and Pi 1.10.0. macOS and Windows have a more limited [inspection path](docs/security.md#macos-and-windows). The shell examples below use POSIX syntax. Build a local tarball from a trusted source checkout. Keep each trial in its own prefix.

```sh
npm ci --ignore-scripts
archive=$(npm pack --silent)
prefix="$HOME/.local/share/omakase/trial"
npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund "$PWD/$archive"
package="$prefix/node_modules/@mlboe/omakase"
```

In Windows PowerShell, use a local drive, the native Node executable and the installed JavaScript entry point. Use forward slashes or escape backslashes in JSON paths.

```powershell
npm.cmd ci --ignore-scripts
$archive = npm.cmd pack --silent
$prefix = Join-Path $HOME ".local/share/omakase/trial"
npm.cmd install --prefix $prefix --ignore-scripts --no-audit --no-fund (Resolve-Path $archive).Path
$package = Join-Path $prefix "node_modules/@mlboe/omakase"
```

After `@mlboe/omakase@0.1.0` is published, the registry equivalent is `npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund @mlboe/omakase@0.1.0`. Use the same `package` path as above. The release command for an authorized maintainer is `npm publish "$archive" --access public`.

Use [config.example.json](config.example.json) as a template for `~/.config/omakase/config.json`. Replace the placeholder endpoint and model and supply the named key in the host environment. To choose different reviewers, put complete files in `~/.config/omakase/agy.json` and `~/.config/omakase/pi.json`. An absolute `OMAKASE_CONFIG` overrides discovery. See [configuration and prompts](docs/configuration.md) for independent Gemini and Pi Responses examples, including Pi-managed credentials. An optional [local review method](docs/configuration.md#local-review-method) replaces the preset introduction and is sent to the configured reviewer.

```sh
node "$package/dist/integrations/agy/bin.js" --check-config agy
node "$package/dist/integrations/agy/bin.js" --check-config pi
```

In PowerShell, use `node (Join-Path $package "dist/integrations/agy/bin.js") --check-config pi` or substitute `agy`. Run the check for each host you use. It validates local settings, prompt assets and any named environment key or CA. Pi provider references are checked for syntax only. No request is sent.

## Antigravity CLI

Omakase is a supplementary [PreToolUse check](https://antigravity.google/docs/hooks/). **Choose Ask (ACP `default`) if you rely on Omakase as your primary approver.** In agy 1.5.32, native Auto can override PreToolUse approval. When agy merges decisions, native `ask` takes precedence over hook `auto_approve`. This can happen when Auto cannot finish assessing an outside-sandbox command. An explicit hook `deny` still blocks. Ask retains ordinary [host rules](https://antigravity.google/docs/permissions/) and other hooks.

In Orca 1.4.316, use **Settings → Agents → Antigravity → Permissions → Ask for approval** for new chats. Check the effective mode in the new session. See [worker inheritance and limits](docs/security.md#antigravity) for local cross-agent launches.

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

With Pi 1.10.0, register the installed directory as a personal [Pi package](https://docs.pi.dev/latest/packages). This loads the [extension](https://docs.pi.dev/latest/extensions) in-process, globally for ordinary sessions using that Pi agent directory. Other extensions remain registered.

```sh
pi install "$package"
pi list
pi
```

After registry publication, `pi install npm:@mlboe/omakase@0.1.0` is an alternative to the local registration. Choose one source. To retire it, run `pi remove "$package"` or `pi remove npm:@mlboe/omakase@0.1.0` with the original source, then restart Pi.

Ask Pi to read a README. A built-in read goes through review even in the workspace. Print mode has no confirmation UI. Check tool errors and stderr because Pi can exit successfully after a blocked call. Load only trusted extensions. For Bash, Pi's executor receives the exact command including any configured prefix and the same shell selection reviewed for this call. An ask requires fresh confirmation of that specific proposal.

For upgrades, see [cutover and rollback](docs/operations.md). For development, see [architecture and isolated verification](docs/development.md).
