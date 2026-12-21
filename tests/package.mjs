// Run after the clean build. Reuse dist for both pack commands without running prepack again.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const scratch = mkdtempSync(join(tmpdir(), "omakase-package-"));
try {
  const pack = (...args) => {
    const entries = JSON.parse(
      execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--json", ...args], { encoding: "utf8" }),
    );
    assert.equal(entries.length, 1);
    return entries[0];
  };
  const expectedFiles = globSync([
    "dist/**/*.js",
    "prompts/*.md",
    "docs/*.md",
    "config.example.json",
    "LICENSE",
    "package.json",
    "README.md",
  ]).sort();
  const dryRun = pack("--dry-run");
  assert.deepEqual(dryRun.files.map(({ path }) => path).sort(), expectedFiles);
  const archive = pack("--pack-destination", scratch);
  assert.deepEqual(archive.files, dryRun.files);
  console.log(`Dry run and tarball agree on ${expectedFiles.length} published files.`);

  const install = join(scratch, "install");
  execFileSync(
    "npm",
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
  assert.deepEqual(manifest.engines, { node: "^22.21.0 || >=24.5.0" });
  assert.deepEqual(manifest.os, ["linux"]);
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

  const result = execFileSync(join(modules, ".bin/omakase"), ["--check-config"], {
    cwd: scratch,
    encoding: "utf8",
    env: {
      HOME: scratch,
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      OMAKASE_CONFIG: join(pkg, "config.example.json"),
      OMAKASE_API_KEY: "synthetic",
    },
  });
  assert.match(result, /Reviewer settings loaded \(openai, gpt\)\. No request sent\./);
  process.stdout.write(result);
  // Exercise the installed package with Pi's own loader in disposable global settings.
  execFileSync(
    process.execPath,
    ["--test", "--test-name-pattern=^(native Pi|interactive Pi)", "tests/pi.smoke.mjs"],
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
