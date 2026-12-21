const protectedPath =
  /(^|\/)\.(bashrc|bash_profile|bash_login|bash_logout|bash_aliases|profile|zshrc|zshenv|zprofile|zlogin|xprofile|xinitrc|pam_environment|gitconfig)$|^\/etc\/|(^|\/)\.config\/(systemd|autostart|environment\.d|fish|git)\/|(^|\/)crontab|(^|\/)\.ssh\/|(^|\/)\.git(\/|$)|(^|\/)\.local\/bin\/|\.gemini\/config\/|(^|\/)hooks\.json$|(^|\/)mcp_config\.json$|\.gemini\/antigravity-cli\/settings\.json$|(^|\/)\.antigravity\/settings\.json$|\/\.system_generated\/|(^|\/)[._]agents?(\/|$)|(^|\/)\.(claude|codex)(\/|$)|(^|\/)\.(gemini|cursor)\/(skills|rules|commands)(\/|$)|(^|\/)\.vscode\/(tasks|launch|settings|extensions)\.json$|(^|\/)(AGENTS|CLAUDE|GEMINI)\.md$|(^|\/)transcript(_full)?\.jsonl$/i;
import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { paths, secret, under } from "../../core/paths.js";
import { ConfigError, configPaths, harnesses, packageRoot, selectedConfig } from "../../core/config.js";
import { check, type Fields } from "../../core/types.js";
export function location(event: Fields, target?: string) {
  const cwd = typeof event.cwd === "string" && event.cwd ? event.cwd : process.cwd();
  check(event.cwd === undefined || typeof event.cwd === "string");
  check(typeof cwd === "string" && isAbsolute(cwd));
  const rawWorkspaces = event.workspacePaths ?? [];
  check(
    Array.isArray(rawWorkspaces) &&
      rawWorkspaces.length <= 128 &&
      rawWorkspaces.every((w) => typeof w === "string" && (!w || isAbsolute(w))),
  );
  const workspaces = rawWorkspaces.filter(Boolean);
  const home = fs.realpathSync.native(homedir());
  const roots = workspaces.map((w) => paths(cwd, w));
  const artifact =
    event.artifactDirectoryPath ||
    (typeof event.conversationId === "string" && /^[\w-]+$/.test(event.conversationId)
      ? join(home, ".gemini/antigravity-cli/brain", event.conversationId)
      : "");
  check(typeof artifact === "string");
  const artifactPath = artifact ? paths(cwd, artifact).real : "";
  const agent_artifact_dir = artifactPath && !under(home, artifactPath) ? artifactPath : "";
  const dest = target ? paths(cwd, target) : undefined;
  const dirs = new Set<string>();
  for (let dir of [
    ...roots.map((r) => r.real),
    paths(cwd, cwd).real,
    ...(dest ? [dirname(dest.real)] : []),
  ]) {
    while (!dirs.has(dir)) {
      dirs.add(dir);
      dir = dirname(dir);
    }
  }
  const ordered = Array.from(dirs).sort(
    (a, b) => a.split(sep).length - b.split(sep).length || a.localeCompare(b),
  );
  const rules = [
    ...["AGENTS.md", "GEMINI.md"].flatMap((file) => ordered.map((dir) => join(dir, file))),
    join(home, ".gemini/GEMINI.md"),
  ];
  function ordinary(write: boolean) {
    // A lexical path cannot establish trusted-root membership through portable aliases.
    if (process.platform !== "linux") return false;
    if (!dest || !target || target.includes("://") || /^~[^/]/.test(target)) return false;
    const { raw, real } = dest;
    try {
      const configs = [...new Set(harnesses.flatMap(configPaths))].map((path) => paths(cwd, path));
      for (const harness of harnesses) {
        let file: string | undefined;
        try {
          file = selectedConfig(harness)?.promptFile;
        } catch (error) {
          // Invalid Pi settings must not redirect an ordinary agy action to a provider.
          if (harness === "agy" || !(error instanceof ConfigError)) throw error;
        }
        if (!file) continue;
        try {
          configs.push(paths(cwd, file));
        } catch (error) {
          // An unresolved Pi method must not discard the other path exclusions.
          if (harness === "agy") throw error;
        }
      }
      if (
        [raw, real].some(
          (p) =>
            secret(p) ||
            protectedPath.test(p) ||
            under(p, resolve(packageRoot)) ||
            configs.some((config) => p === config.raw || p === config.real),
        )
      )
        return false;
      if (rules.some((rule) => paths(cwd, rule).real === real)) return false;
      const valid = roots.filter((r) => !under(home, r.real) && !r.real.startsWith(`${home}/.`));
      if (agent_artifact_dir) valid.push({ real: agent_artifact_dir, raw: agent_artifact_dir });
      if (
        write &&
        (!valid.some(
          (r) => under(real, r.real) && real !== r.real && (under(raw, r.raw) || under(raw, r.real)),
        ) ||
          valid.some((r) => real === r.real))
      )
        return false;
      const st = fs.lstatSync(real, { throwIfNoEntry: false });
      return st ? st.isFile() && st.nlink === 1 : !fs.lstatSync(raw, { throwIfNoEntry: false });
    } catch {
      return false;
    }
  }
  return { cwd, workspaces, agent_artifact_dir, rules, ordinary };
}
