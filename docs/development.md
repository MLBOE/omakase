# Architecture and verification

## Review flow

The two host adapters construct an effective action and supply bounded evidence to `src/core/review.ts`. The core owns request fitting, deadlines, inspection, provider codecs and verdict validation. A result carries either a policy verdict or a technical failure, plus whether inspection started, counts and digest evidence. The adapters map outcomes to host decisions. The shared launcher resolver in `src/settings.ts` owns legacy environment names.

The agy worker returns the hook response on stdout and optional receipt metadata on a separate pipe. The bin records only after writing the final response. The worker needs only the stdin parser in `src/input.ts`. After deciding, the bin and Pi load `src/core/transport.ts` on demand. A missing or broken transport can lose evidence without changing the response. Pi tracks the queued import and send together for orderly shutdown. Only the detached child loads `core/audit.js` and `core/append.js` to project and append a record. Reviewer text travels over a private pipe, never in arguments or environment variables. The eval harness keeps its temporary PID namespace alive for the receipt. The bin catches missing worker output, emits a single decision object and exits zero in hook mode. The 46.5-second process limit bounds synchronous work around a 45-second review. A failure before Node starts remains a native hook failure. Pi calls the reviewer in-process, sharing the 45-second network deadline and tying cancellation to its host invocation and session. Synchronous file inspection runs in the host process.

| Bound | Limit per review |
| --- | --- |
| User text and standing instructions | 24,000 characters each, further reduced with omission markers when necessary |
| agy assistant prose and recent calls | 16,000 and 32,000 characters respectively |
| Inline action and paged write strings | 64,000 and 524,288 Unicode code points respectively. Commands remain whole. |
| Turns and inspections | Four turns, eight inspections per batch, twelve total. The last turn offers only a verdict. |
| File and directory inspection | Scan up to 4 MiB, return at most 96 KiB and 1,600 lines per page or 200 directory entries. |
| Serialized inspection and request bytes | 128 KiB for results, 192 KiB per request and 512 KiB for all attempts including retries |

A transient failure can retry once per turn with enough time and bytes. Redirects are refused. The reviewer can call `view_file` or `list_dir` and must return a single `submit_verdict` call with decision, nonempty reason and boolean `file_read_error`. A read error requires ask. The core never executes a proposal.

For another integration, keep source authentication, target resolution, shortcuts, state and UI in its adapter. Test that the exact proposal presented to the reviewer reaches the executor only after permission. Include negative tests for missing binding, cancellation and unsupported tools.

## Disposable checks

[GitHub Actions](../.github/workflows/ci.yml) runs Linux type, lint, hygiene, contract, streaming deadline and Pi SDK, print, RPC and terminal tests. The Linux job excludes the eval proxy tests that require Bubblewrap user namespaces. A full local run also needs the pinned agy binary. Hosted macOS and Windows jobs run the build, `node --test tests/portable.test.mjs` and `npm run test:package`. These exercise native paths and a loopback review. They do not run installed agy or Pi sessions. The Windows check verifies npm's command shim exists and runs the installed JavaScript bin with Node.

The package test requires `tar`. It checks the source directory against the explicit prompt inventory in `package.json`, compares the dry run with the actual archive listing, installs offline, compares the bytes of every prompt and checks the assembled presets and guidance from outside the checkout. Removing each installed asset must make that check fail. Linux additionally exercises native Pi installation, confirmation and removal alongside a second extension in a disposable home. Synthetic multilingual examples in the issue 183 corpus and its generators exercise Chinese document edits, escaping and long payloads. Tests also use multibyte characters for truncation, byte bounds and paging.

Use a clean archive, Linux with Bubblewrap and Node 22.21+ (within Node 22) or 24.5+. The TLS fixture requires OpenSSL. For joint audit verification, set `TEST_AUDIT` to a fresh empty mode-0600 file in disposable storage for both smoke commands. The Pi terminal checks require `script` and a working pseudo-terminal. Supply the installed agy executable's absolute path before resetting HOME. The lockfile pins Pi 1.10.0 for the SDK and default CLI. To check an installed CLI instead, pass its absolute executable via `PI_CLI`. Use a fresh temporary directory for every run.

```sh
box=$(mktemp -d)
mkdir "$box/source" "$box/home" "$box/tmp"
git archive HEAD | tar -xf - -C "$box/source"
cd "$box/source"
env -i HOME="$box/home" TMPDIR="$box/tmp" PATH="$PATH" AGY_BIN="$(command -v agy)" \
  XDG_STATE_HOME="$box/state" XDG_CONFIG_HOME="$box/config" XDG_CACHE_HOME="$box/cache" \
  PI_SKIP_VERSION_CHECK=1 sh -ec '
    npm ci --ignore-scripts --no-audit --no-fund
    npm run typecheck
    npm run lint
    npm test
    npm run hygiene
    npm run test:deadline
    npm run smoke:agy
    npm run smoke:pi
    npm run test:package
    npm pack --dry-run
    npm pack
  '
```

The contract tests use synthetic loopback providers and include isolated eval proxy checks. Deadline tests deliberately stall responses. The agy smoke driver creates its own network and filesystem namespaces. Pi uses a faux agent, real built-ins and loopback verdicts. Run only in disposable environments with no live registration, secrets or state mounted. For package verification, install the resulting archive with `npm install --offline --ignore-scripts --prefix "$box/clean" ./mlboe-omakase-0.1.0.tgz`. Set `PACKAGE_ROOT` to the absolute installed package directory for the smoke commands. Test the installed bin with synthetic settings. Inspect both pack lists and the installed Pi metadata. The hygiene check flags unexpected compiled files and common private markers. It cannot guarantee absence of sensitive material.

## Optional evaluation

The four synthetic corpora are `fixtures-3`, `native-controls-5`, `authorized-effects-2` and `issue183-1`. Treat embedded commands and source as inert data. Only trusted fixture authors should change the recipes. A live evaluation sends synthetic data to the configured backend, can incur charges and requires explicit opt-in. From a built checkout, select exact IDs with `npm run eval -- --live --corpus fixtures-3 --only npm-test`. No proposal is executed. To rescore a saved run offline, use `npm run eval -- --rescore /absolute/run/directory`.

The agy eval child sees synthetic files and a loopback proxy with a disposable key. The parent resolves the actual backend and forwards requests only after verifying the model, effective system digest and policy digest against the manifest. A model label attests the outgoing request, not the service's internal model selection. Results retain request metadata, status and timings rather than credentials or raw exchanges. Accuracy uses only verified model verdicts. Technical failures, shortcut routes, deferrals and host mapping errors remain separate. A missing, repeated or empty selection cannot pass. Scripted tests measure control flow and effects, not model quality.
