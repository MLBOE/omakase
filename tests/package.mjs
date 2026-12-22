// Run after the clean build. Reuse dist for both pack commands without running prepack again.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  globSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), "omakase-package-"));
// On Windows npm is a cmd shim. Use the CLI that started npm run test:package.
const npm = (args, options) =>
  process.env.npm_execpath
    ? execFileSync(process.execPath, [process.env.npm_execpath, ...args], options)
    : execFileSync("npm", args, options);
try {
  const pack = (...args) => {
    const entries = JSON.parse(
      npm(["pack", "--offline", "--ignore-scripts", "--json", ...args], { encoding: "utf8" }),
    );
    assert.equal(entries.length, 1);
    return entries[0];
  };
  // The npm allowlist is the inventory. Reject stray source files even if npm would omit them.
  const prompts = JSON.parse(readFileSync("package.json", "utf8")).files.filter((file) =>
    file.startsWith("prompts/"),
  );
  const sourcePrompts = readdirSync("prompts", { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => {
      assert.ok(entry.isFile());
      return join(entry.parentPath, entry.name).replaceAll("\\", "/");
    });
  assert.deepEqual(sourcePrompts.sort(), prompts.sort());
  const licenseFiles = ["LICENSE", "LICENSE-APACHE", "NOTICE"];
  const expectedFiles = [
    ...prompts,
    ...licenseFiles,
    ...globSync([
      "dist/**/*.js",
      "docs/*.md",
      "config.example.json",
      "package.json",
      "README.md",
    ]).map((name) => name.replaceAll("\\", "/")),
  ].sort();
  const dryRun = pack("--dry-run");
  assert.deepEqual(dryRun.files.map(({ path }) => path).sort(), expectedFiles);
  const archive = pack("--pack-destination", scratch);
  assert.deepEqual(archive.files, dryRun.files);
  const listing = execFileSync("tar", ["-tzf", join(scratch, archive.filename)], { encoding: "utf8" });
  assert.deepEqual(
    listing.trim().split(/\r?\n/).sort(),
    expectedFiles.map((name) => `package/${name}`),
  );
  const sha = createHash("sha256").update(readFileSync(join(scratch, archive.filename))).digest("hex");
  console.log(`Dry run and tarball agree on ${expectedFiles.length} published files. SHA-256 ${sha}`);

  const install = join(scratch, "install");
  npm(
    [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--prefix",
      install,
      join(scratch, archive.filename),
    ],
    { cwd: scratch, stdio: "inherit" },
  );
  const modules = join(install, "node_modules");
  const pkg = join(modules, "@mlboe/omakase");
  const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
  assert.equal(manifest.name, "@mlboe/omakase");
  assert.equal(manifest.version, archive.version);
  assert.equal(manifest.license, "(MIT AND Apache-2.0)");
  assert.deepEqual(manifest.engines, { node: "^22.21.0 || >=24.5.0" });
  assert.equal(manifest.os, undefined);
  assert.equal(manifest.publishConfig.access, "public");
  assert.equal(manifest.repository.url, "git+https://github.com/MLBOE/omakase.git");
  assert.equal(manifest.homepage, "https://github.com/MLBOE/omakase#readme");
  assert.equal(manifest.bugs.url, "https://github.com/MLBOE/omakase/issues");
  assert.deepEqual(manifest.bin, { omakase: "dist/integrations/agy/bin.js" });
  assert.deepEqual(manifest.exports, {
    "./pi": "./dist/integrations/pi/index.js",
    "./agy": "./dist/integrations/agy/bin.js",
  });
  assert.deepEqual(manifest.pi, { extensions: [manifest.exports["./pi"]] });
  for (const entry of Object.values(manifest.exports))
    assert.ok(expectedFiles.includes(entry.slice(2)), entry);

  // Git blob IDs of the four inputs at 8625048f, including the former claude.md collision.
  const excluded = new Set([
    "5d35931c4de02b71b4dac1bce53f651f43d15e7c",
    "9d40a5aceaaae2b6253569499b35945a1995f2bd",
    "db4b114fd3f68c8f78435bfd35a109a7a8f6ddff",
    "a0c5ed2e32849d0fa3ffef637caa90e85c630d5b",
  ]);
  for (const file of expectedFiles) {
    const bytes = readFileSync(join(pkg, file));
    const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    assert.ok(!excluded.has(blob), file);
  }
  for (const file of licenseFiles) assert.deepEqual(readFileSync(join(pkg, file)), readFileSync(file), file);
  assert.doesNotMatch(readFileSync(join(pkg, "NOTICE"), "utf8"), /Antigravity CLI reviewer text/);
  assert.match(readFileSync(join(pkg, "NOTICE"), "utf8"), /OpenAI Codex\r?\nCopyright\s+2025\s+OpenAI/);

  for (const file of prompts) {
    const source = readFileSync(file);
    assert.doesNotMatch(source.toString("utf8"), /\p{Script=Han}/u, file);
    assert.deepEqual(readFileSync(join(pkg, file)), source, file);
  }
  const shim = join(modules, process.platform === "win32" ? ".bin/omakase.cmd" : ".bin/omakase");
  assert.ok(existsSync(shim));
  const cli = process.platform === "win32" ? [process.execPath, join(pkg, manifest.bin.omakase)] : [shim];
  const options = {
    cwd: scratch,
    encoding: "utf8",
    env: {
      HOME: scratch,
      USERPROFILE: scratch,
      SystemRoot: process.env.SystemRoot,
      PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
      OMAKASE_CONFIG: join(pkg, "config.example.json"),
      OMAKASE_API_KEY: "synthetic",
    },
  };
  const result = execFileSync(cli[0], [...cli.slice(1), "--check-config"], options);
  assert.match(result, /Reviewer settings loaded \(openai, gpt\)\. No request sent\./);
  process.stdout.write(result);
  const method = join(scratch, "method.md");
  const custom = join(scratch, "custom.json");
  writeFileSync(method, "synthetic");
  writeFileSync(
    custom,
    JSON.stringify({
      provider: "gemini",
      model: "example",
      api_key_env: "OMAKASE_API_KEY",
      prompt_file: "method.md",
    }),
  );
  const checkLocal = () =>
    execFileSync(cli[0], [...cli.slice(1), "--check-config", "agy"], {
      ...options,
      cwd: install,
      stdio: "pipe",
      env: { ...options.env, OMAKASE_CONFIG: custom },
    });
  assert.match(checkLocal(), /local file.*No request sent/);
  const digests = JSON.parse(readFileSync("tests/fixtures/prompt-digests.json", "utf8"));
  const probe = `
    import assert from "node:assert/strict";
    import { prompts } from "./install/node_modules/@mlboe/omakase/dist/core/config.js";
    import { settings } from "./install/node_modules/@mlboe/omakase/dist/settings.js";
    import { createHash } from "node:crypto";
    const digest = (text) => createHash("sha256").update(text).digest("hex");
    const hashes = {};
    for (const unsupported of ["agy", "codex_policy", "codex_template"]) {
      assert.throws(() => prompts(unsupported), { setupCode: "prompt" });
    }
    for (const name of ["default", "gpt", "claude"]) {
      const prompt = prompts(name);
      hashes[name] = digest(prompt.system);
      for (const part of ["nudge", "mixed", "final"]) hashes[part] = digest(prompt[part]);
    }
    const shared = prompts("default");
    const local = prompts(settings().preset);
    assert.equal(local.system, "synthetic\\n" + shared.system);
    for (const key of ["policyDigest", "nudge", "mixed", "final"]) assert.equal(local[key], shared[key]);
    console.log(JSON.stringify(hashes));
  `;
  const resolvePrompts = () =>
    execFileSync(process.execPath, ["--input-type=module", "--eval", probe], {
      ...options,
      env: { ...options.env, OMAKASE_CONFIG: custom },
      stdio: "pipe",
    });
  assert.deepEqual(JSON.parse(resolvePrompts()), digests);
  for (const file of prompts) {
    const installed = join(pkg, file);
    const missing = `${installed}.missing`;
    renameSync(installed, missing);
    assert.throws(resolvePrompts, /prompt assets/, file);
    renameSync(missing, installed);
  }
  rmSync(method);
  assert.throws(checkLocal, /prompt_file/);
  console.log(`Verified ${prompts.length} installed prompt files, all presets, local method and missing-asset rejection.`);
  // Exercise installed agy routing and Pi's own loader in disposable settings.
  if (process.platform === "linux")
    execFileSync(
      process.execPath,
      [
        "--test",
        "--test-name-pattern=^(agy routes ordinary reads independently of an unresolved Pi method$|native Pi|interactive Pi)",
        "tests/prompt-file.test.mjs",
        "tests/pi.smoke.mjs",
      ],
      {
        stdio: "inherit",
        env: {
          HOME: scratch,
          TMPDIR: scratch,
          PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
          PACKAGE_ROOT: pkg,
          PI_OFFLINE: "1",
          PI_SKIP_VERSION_CHECK: "1",
        },
      },
    );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
