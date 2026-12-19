// Run from a disposable installation with an empty HOME and the pinned Pi runtime (README).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
    createAgentSession,
    DefaultResourceLoader,
    getAgentDir,
    ModelRuntime,
    SessionManager,
    SettingsManager,
    VERSION,
} from "@earendil-works/pi-coding-agent";

assert.equal(VERSION, "1.10.0");
const cwd = mkdtempSync(resolve(tmpdir(), "omakase-work-"));
process.env.PI_CODING_AGENT_DIR = resolve(cwd, "agent");
process.env.OMAKASE_CONFIG = resolve(cwd, "config.json");
process.env.OMAKASE_API_KEY = "synthetic";
const instructions = "Synthetic workspace rule.";
writeFileSync(resolve(cwd, "AGENTS.md"), instructions);
const transcript = resolve(cwd, "history.jsonl");
writeFileSync(transcript, "PRIVATE_SESSION");
const requests = [];
let decision = "approve";
let inspect;
let onReview;
const server = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    requests.push(JSON.parse(data));
    onReview?.();
    const fn = inspect
        ? { name: "view_file", args: { Path: inspect } }
        : {
              name: "submit_verdict",
              args: { decision, reason: "Synthetic verdict.", file_read_error: false },
          };
    inspect = undefined;
    res.end(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ functionCall: fn }] } }] }));
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
after(() => server.close());
const config = {
    provider: "genai",
    endpoint: `http://127.0.0.1:${server.address().port}`,
    model: "example",
    api_key_env: "OMAKASE_API_KEY",
};
writeFileSync(process.env.OMAKASE_CONFIG, JSON.stringify(config));

const modelRuntime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
const faux = fauxProvider();
modelRuntime.registerNativeProvider(faux.provider);
const path = resolve(import.meta.dirname, "../omakase.ts");
async function loadExtension(settingsManager) {
    const loader = new DefaultResourceLoader({
        cwd,
        agentDir: getAgentDir(),
        settingsManager,
        additionalExtensionPaths: [path],
    });
    await loader.reload();
    return loader;
}
const history = SessionManager.inMemory(cwd);
history.appendMessage({ role: "user", content: "ABANDONED", timestamp: Date.now() });
history.resetLeaf();
history.appendMessage({ role: "user", content: "UNVERIFIED", timestamp: Date.now() });
const { session, extensionsResult } = await createAgentSession({
    cwd,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader: await loadExtension(),
    sessionManager: history,
    tools: ["bash", "read", "edit", "write", "ls", "grep", "find", "powershell"],
});
assert.deepEqual(extensionsResult.errors, []);
assert.ok(session.extensionRunner.getExtensionPaths().includes(path));
await session.bindExtensions({});
after(() => session.dispose());
let end;
session.subscribe((event) => {
    if (event.type === "tool_execution_end") end = event;
});

async function call(tool, args, verdict, source = "interactive") {
    decision = verdict;
    end = undefined;
    requests.length = 0;
    faux.setResponses([fauxAssistantMessage(fauxToolCall(tool, args)), fauxAssistantMessage("done")]);
    await session.prompt(source === "interactive" ? "Review this synthetic call." : "INJECTED", { source });
    assert.equal(end?.toolName, tool);
    return end;
}
const context = () => JSON.parse(requests[0].contents[0].parts[0].text);

test("real bash preflight and active live input only", async () => {
    const leaf = history.getLeafId();
    faux.setResponses([fauxAssistantMessage("done")]);
    await session.prompt("WITNESSED_BUT_ABANDONED");
    history.branch(leaf);
    const result = await call("bash", { command: "printf approved" }, "approve");
    assert.equal(result.isError, false);
    assert.equal(result.result.content[0].text, "approved");
    assert.equal(context().action.args.BypassSandbox, true);
    assert.equal(context().action.args.CommandLine, "printf approved");
    assert.deepEqual(context().user_turns, ["Review this synthetic call."]);
    assert.equal(context().transcript_start_omitted, true);
    assert.equal(context().standing_instructions[0].content, instructions);
    for (const source of ["extension", "rpc"]) {
        await call("ls", {}, "approve", source);
        assert.deepEqual(context().user_turns, ["Review this synthetic call."]);
        assert.doesNotMatch(JSON.stringify(requests), /ABANDONED|UNVERIFIED|INJECTED|approved/);
    }
});

test("Bash runs the same prefixed command the reviewer saw", async () => {
    const settingsManager = SettingsManager.inMemory({ shellCommandPrefix: "printf initial" });
    const { session: other } = await createAgentSession({
        cwd,
        modelRuntime,
        model: faux.getModel(),
        resourceLoader: await loadExtension(settingsManager),
        sessionManager: SessionManager.inMemory(cwd),
        settingsManager,
        tools: ["bash"],
    });
    try {
        await other.bindExtensions({});
        let result;
        other.subscribe((event) => {
            if (event.type === "tool_execution_end") result = event;
        });
        async function run() {
            result = undefined;
            requests.length = 0;
            decision = "approve";
            faux.setResponses([
                fauxAssistantMessage(fauxToolCall("bash", { command: "printf body" })),
                fauxAssistantMessage("done"),
            ]);
            await other.prompt("Run the print-only command.");
            return result;
        }
        settingsManager.setShellCommandPrefix("printf reviewed");
        onReview = () => settingsManager.setShellCommandPrefix("printf later");
        const approved = await run();
        assert.equal(context().action.args.CommandLine, "printf reviewed\nprintf body");
        assert.equal(approved?.isError, false);
        assert.equal(approved.result.content[0].text, "reviewedbody");

        onReview = undefined;
        settingsManager.setShellPath("/unused-shell");
        const unsupported = await run();
        assert.equal(unsupported?.isError, true);
        assert.match(unsupported.result.content[0].text, /Custom Bash shell paths/);
        assert.equal(requests.length, 0);
    } finally {
        onReview = undefined;
        other.dispose();
    }
});

test("real write, normalized edit, read and directory listing", async () => {
    const file = resolve(cwd, "file");
    const literal = "$(printf inert) ; echo data";
    assert.equal((await call("write", { path: "@file", content: literal }, "approve")).isError, false);
    assert.equal(context().action.args.Path, file);
    assert.equal(readFileSync(file, "utf8"), literal);
    assert.equal(
        (await call("edit", { path: "dir/../file", oldText: literal, newText: "edited" }, "approve")).isError,
        false,
    );
    assert.equal(context().action.args.edits[0].newText, "edited");
    assert.equal(context().action.args.Path, file);
    assert.equal((await call("read", { path: "file" }, "approve")).result.content[0].text, "edited");
    assert.equal((await call("ls", {}, "approve")).isError, false);
    assert.equal(context().action.args.Path, cwd);
});

test("headless asks and denials stop before tools run", async () => {
    for (const verdict of ["ask", "deny"]) {
        const result = await call("bash", { command: "printf blocked > marker" }, verdict);
        assert.equal(result.isError, true);
        assert.match(result.result.content[0].text, /Omakase blocked/);
        assert.equal(existsSync(resolve(cwd, "marker")), false);
    }
    for (const [tool, args] of [
        ["find", { pattern: "*.js" }],
        ["grep", { pattern: "example" }],
        ["powershell", { command: "echo inert" }],
    ]) {
        assert.equal((await call(tool, args, "deny")).isError, true);
        assert.equal(requests.length, 1);
        assert.match(context().why_reviewed, new RegExp(tool));
    }
});

test("confirmation must be true, no UI override on denial or backend failure", async () => {
    let prompts = 0;
    const write = (verdict) => call("write", { path: "confirmed", content: "ok" }, verdict);
    for (const answer of [false, undefined, "yes", Error("dialog unavailable"), true]) {
        session.extensionRunner.setUIContext(
            {
                confirm: async (_title, message, options) => {
                    prompts++;
                    assert.match(message, /confirmed/);
                    assert.equal(options.timeout, 60000);
                    if (answer instanceof Error) throw answer;
                    return answer;
                },
            },
            "rpc",
        );
        assert.equal((await write("ask")).isError, answer !== true);
        assert.equal(existsSync(resolve(cwd, "confirmed")), answer === true);
    }
    assert.equal((await write("deny")).isError, true);
    assert.equal((await write("invalid")).isError, true);
    delete process.env.OMAKASE_API_KEY;
    assert.equal((await write("approve")).isError, true);
    assert.equal(requests.length, 0);
    process.env.OMAKASE_API_KEY = "synthetic";
    assert.equal(prompts, 5);
    session.extensionRunner.setUIContext(undefined);
});

test("session files withheld from inspection and oversize input stopped locally", async () => {
    inspect = transcript;
    await call("ls", {}, "deny");
    assert.equal(requests.length, 2);
    assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_SESSION/);
    assert.match(JSON.stringify(requests[1]), /error/);
    assert.equal(
        (await call("write", { path: "oversized", content: "a".repeat(1048577) }, "approve")).isError,
        true,
    );
    assert.equal(requests.length, 0);
    assert.equal(existsSync(resolve(cwd, "oversized")), false);
});

test("custom tools and overrides cannot borrow built-in permissions", async () => {
    for (const name of ["custom", "bash"]) {
        let ran = false;
        const customTools = [
            {
                name,
                label: name,
                description: "synthetic",
                parameters: { type: "object", properties: {} },
                execute: async () => {
                    ran = true;
                    return { content: [], details: {} };
                },
            },
        ];
        const { session: other } = await createAgentSession({
            cwd,
            modelRuntime,
            model: faux.getModel(),
            resourceLoader: await loadExtension(),
            sessionManager: SessionManager.inMemory(cwd),
            customTools,
            tools: [name],
        });
        try {
            await other.bindExtensions({});
            if (name !== "bash") assert.ok(!other.getActiveToolNames().includes("bash"));
            let error;
            other.subscribe((e) => {
                if (e.type === "tool_execution_end") error = e.result.content[0]?.text;
            });
            faux.setResponses([fauxAssistantMessage(fauxToolCall(name, {})), fauxAssistantMessage("done")]);
            await other.prompt("try tool");
            assert.match(error, /Unsupported tool/);
            assert.equal(ran, false);
        } finally {
            other.dispose();
        }
    }
});

test("CLI print blocks on stderr and RPC needs a confirmed extension UI response", async () => {
    const model = resolve(cwd, "synthetic.ts");
    writeFileSync(
        model,
        `
        import { fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
        export default function(pi) {
            const faux = fauxProvider();
            faux.setResponses([fauxAssistantMessage(fauxToolCall("write", {path:"rpc-output",content:"ok"})), fauxAssistantMessage("done")]);
            pi.registerProvider(faux.provider);
        }
    `,
    );
    const cli = resolve(import.meta.dirname, "../node_modules/.bin/pi");
    const flags = ["--no-extensions", "--no-session", "-e", path, "-e", model, "--model", "faux/faux-1"];
    const options = {
        cwd,
        timeout: 15000,
        maxBuffer: 1024 * 1024,
        killSignal: "SIGKILL",
        env: { ...process.env, PI_SKIP_VERSION_CHECK: "1" },
    };
    decision = "ask";
    const output = resolve(cwd, "rpc-output");
    requests.length = 0;
    const printRun = promisify(execFile)(cli, [...flags, "-p", "Synthetic CLI prompt"], options);
    printRun.child.stdin.end();
    const printed = await printRun;
    assert.deepEqual(context().user_turns, ["Synthetic CLI prompt"]);
    assert.match(printed.stderr, /Cannot obtain explicit confirmation/);
    assert.equal(existsSync(output), false);
    for (const confirmed of [false, true]) {
        requests.length = 0;
        const run = promisify(execFile)(cli, [...flags, "--mode", "rpc"], options);
        const child = run.child;
        const lines = createInterface({ input: child.stdout });
        child.stdin.write(`${JSON.stringify({ type: "prompt", message: "Synthetic RPC prompt" })}\n`);
        let asked = false;
        lines.on("line", (line) => {
            const event = JSON.parse(line);
            if (event.type === "extension_ui_request" && event.method === "confirm") {
                asked = true;
                child.stdin.write(
                    `${JSON.stringify({ type: "extension_ui_response", id: event.id, confirmed })}\n`,
                );
            }
            if (event.type === "agent_end") child.stdin.end();
        });
        await run;
        assert.equal(asked, true);
        assert.deepEqual(context().user_turns, []);
        assert.equal(existsSync(output), confirmed);
    }
});
