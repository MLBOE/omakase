import * as fs from "node:fs";
import { resolve, dirname, join, isAbsolute, sep, parse as parsePath } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { check, utf8, shorten, chars } from "./types.js";
const auditOverride = () => process.env.OMAKASE_LOG || process.env.AGY_APPROVE_LOG;
const stateLog = (directory: string) =>
  join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), directory, "decisions.jsonl");

/** Lexical only. Append requires a canonical absolute destination so exclusions
 * never need to probe an unrelated (possibly stalled) mount. */
export function auditPath() {
  if (process.platform !== "linux") return;
  const file = auditOverride() || stateLog("omakase");
  if (isAbsolute(file) && resolve(file) === file) return file;
}

// Preserve the former default's exclusions without reading it or routing appends to it.
export function isAuditPath(path: string) {
  return path === auditPath() || (process.platform === "linux" && path === stateLog("agy-approve-for-me"));
}

const knownSecret =
  /(^|[/~])\.ssh(\/|$)|id_(rsa|dsa|ecdsa|ed25519)|\.aws\/|\.gnupg|\.netrc|\.git-credentials|\.pgpass|(^|\/)\.env(\.|$)|\.env$|\/etc\/(shadow|gshadow|sudoers)|\.kube\/config|\.docker\/config|\.config\/(gh|gcloud|rclone)\/|(^|\/)\.(npmrc|pypirc)$|(^|\/)auth\.json$|(^|\/)(logins\.json|key[34]\.db)$|\.pem$|\.key$|\.password-store|_history$|^\/proc\/(\d+|self|thread-self)\/|login data/i;
const credentialWord =
  /(^|\/)\.?(secrets?|tokens?|credentials?|creds|passwords?|passwd|api[-_]?keys?|private[-_]?keys?|cookies|keyrings?)\/|(^|\/)([^/]*[-_.])?(secrets?|tokens?|credentials?|creds|passwords?|passwd|api[-_]?keys?|private[-_]?keys?|cookies|keyrings?)(\.[^./]+)?$/i;
const sourceFile =
  /\.(?:[cm]?[jt]sx?|py|rb|erb|go|rs|[ch]|cpp|cc|hpp|cs|java|kt|swift|php|lua|sh|html|css|vue|svelte)$/i;
export function secret(path: string) {
  if (isAuditPath(path)) return true;
  if (process.platform === "win32") path = path.replaceAll("\\", "/");
  return knownSecret.test(path) || (!sourceFile.test(path) && credentialWord.test(path));
}
export const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export function under(p: string, root: string) {
  return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
}
// Accept local drive paths only. Reject device names, streams, drive-relative paths,
// UNC shares, trailing-dot/space aliases and DOS short names before filesystem access.
function localPath(path: string) {
  if (process.platform !== "win32") return;
  check(/^[A-Za-z]:[\\/]/.test(path));
  for (const part of path.slice(3).split(/[\\/]/))
    check(!/[:*?"<>|]|[. ]$|~[0-9]|^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(part));
}

/** Preserve symlink/.. semantics, including for a missing leaf. */
export function paths(cwd: string, name: string) {
  check(isAbsolute(cwd) && name && name.length <= 4096 && !name.includes("\0"));
  const expanded = name === "~" || name.startsWith("~/") ? homedir() + name.slice(1) : name;
  if (process.platform !== "linux") {
    if (process.platform === "win32" && (isAbsolute(expanded) || expanded.includes(":"))) localPath(expanded);
    check(!expanded.split(sep === "/" ? "/" : /[\\/]/).includes(".."));
    const raw = resolve(cwd, expanded);
    localPath(raw);
    // No link traversal here. Portable reads verify every component before opening.
    return { raw, real: raw };
  }
  const full = isAbsolute(expanded) ? expanded : `${cwd}/${expanded}`;
  let real = "/",
    links = 0;
  const pending = full.split("/").reverse();
  while (pending.length) {
    const part = pending.pop();
    if (!part || part === ".") continue;
    if (part === "..") {
      real = dirname(real);
      continue;
    }
    const p = join(real, part);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) {
      check(++links <= 40);
      const target = fs.readlinkSync(p);
      if (isAbsolute(target)) real = "/";
      pending.push(...target.split("/").reverse());
    } else real = p;
  }
  return { raw: resolve(full), real };
}
const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
// Linux O_PATH opens a searchable directory for descriptor-relative traversal.
const O_PATH = 0x200000;
export class EvidenceError extends Error {
  constructor(
    readonly causeCode:
      | "withheld"
      | "not_regular"
      | "not_directory"
      | "binary"
      | "invalid_range"
      | "invalid_request",
  ) {
    super(causeCode);
  }
}
export function fdPath(fd: number) {
  return `/proc/self/fd/${fd}`;
}
/** Without procfs, only return bytes from a verified regular file. Recheck the
 * entire chain around the read and compare full-width file IDs with the open handle.
 * Node exposes no equivalent handle for verifying a directory stream. */
function portableFile<T>(path: string, fn: (fd: number, info: fs.Stats) => T): T {
  check(process.platform === "darwin" || process.platform === "win32");
  localPath(path);
  const root = parsePath(path).root;
  const parts = path.slice(root.length).split(sep);
  let current = root;
  const chain = parts.map((part, i) => {
    current = join(current, part);
    const st = fs.lstatSync(current, { bigint: true });
    check(st.ino !== 0n && !st.isSymbolicLink());
    if (i < parts.length - 1) check(st.isDirectory());
    else check(st.isFile() && st.nlink === 1n);
    return { path: current, st };
  });
  const leaf = chain[chain.length - 1].st;
  check(fs.realpathSync.native(path) === path);
  const flags = process.platform === "darwin" ? O_RDONLY | O_NONBLOCK | O_NOFOLLOW : O_RDONLY;
  const fd = fs.openSync(path, flags);
  try {
    const verify = () => {
      const info = fs.fstatSync(fd, { bigint: true });
      check(info.isFile() && info.nlink === 1n && info.dev === leaf.dev && info.ino === leaf.ino);
      check(info.size === leaf.size && info.ctimeNs === leaf.ctimeNs);
      for (const entry of chain) {
        const now = fs.lstatSync(entry.path, { bigint: true });
        check(!now.isSymbolicLink() && now.dev === entry.st.dev && now.ino === entry.st.ino);
      }
      check(fs.realpathSync.native(path) === path);
    };
    verify();
    const result = fn(fd, fs.fstatSync(fd));
    verify();
    return result;
  } finally {
    fs.closeSync(fd);
  }
}

/** Linux descriptor-relative traversal. The final object must still identify
 * the canonical path. A renamed component, link or special file fails closed. */
export function opened<T>(path: string, directory: boolean, fn: (fd: number, info: fs.Stats) => T): T {
  check(isAbsolute(path) && resolve(path) === path);
  if (process.platform !== "linux") {
    if (directory) throw new EvidenceError("withheld");
    return portableFile(path, fn);
  }
  let fd = fs.openSync("/", O_PATH | O_DIRECTORY);
  try {
    const parts = path.split("/").filter(Boolean);
    for (const [i, part] of parts.entries()) {
      const ancestor = i < parts.length - 1;
      const dir = directory || ancestor;
      const child = `${fdPath(fd)}/${part}`;
      const before = fs.lstatSync(child);
      if (dir && !before.isDirectory()) throw new EvidenceError("not_directory");
      if (!dir && !before.isFile()) throw new EvidenceError("not_regular");
      const next = fs.openSync(
        child,
        (ancestor ? O_PATH : O_RDONLY) | O_NONBLOCK | O_NOFOLLOW | (dir ? O_DIRECTORY : 0),
      );
      fs.closeSync(fd);
      fd = next;
      const after = fs.fstatSync(fd);
      check(after.ino === before.ino && after.dev === before.dev);
    }
    const st = fs.fstatSync(fd);
    if (directory && !st.isDirectory()) throw new EvidenceError("not_directory");
    if (!directory && !st.isFile()) throw new EvidenceError("not_regular");
    check(fs.readlinkSync(fdPath(fd)) === path);
    const result = fn(fd, st);
    check(fs.readlinkSync(fdPath(fd)) === path);
    return result;
  } finally {
    fs.closeSync(fd);
  }
}
function readSnapshot(fd: number, size: number, limit: number, tail = false) {
  const offset = tail ? Math.max(0, size - limit) : 0;
  const data = Buffer.alloc(Math.min(size, limit));
  let used = 0;
  while (used < data.length) {
    const n = fs.readSync(fd, data, used, data.length - used, offset + used);
    check(n > 0);
    used += n;
  }
  return { data, partial: size > limit };
}
export function read(path: string, limit: number, tail = false) {
  return opened(path, false, (fd, info) => {
    // The writer refuses multiple links. Withhold a later hard-link alias
    // by recognizing our row prefix on the already-open evidence descriptor.
    if (info.nlink > 1) {
      const head = readSnapshot(fd, info.size, 256).data.toString();
      if (
        /^\{"time":"[^"]+",(?:"id":"[\da-f-]{36}","event":"(decision|observation)","host":"(agy|pi)"|"tool":"\w+",.*"path":"(?:file_fast|error|model)"|"path":"error","failure":"invalid_event")/.test(
          head,
        )
      )
        throw new EvidenceError("withheld");
    }
    return readSnapshot(fd, info.size, limit, tail);
  });
}
export function textFile(path: string, limit: number) {
  const { data, partial } = read(path, limit);
  check(!partial && !data.includes(0));
  return utf8(data);
}
/** Bounded read of an operator-selected CA or a fixed package asset. Symlinks are supported. */
export function assetText(path: string, limit: number) {
  const fd = fs.openSync(path, O_RDONLY | O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    check(info.isFile() && info.size <= limit);
    const { data } = readSnapshot(fd, info.size, limit);
    check(!data.includes(0));
    return utf8(data);
  } finally {
    fs.closeSync(fd);
  }
}
export function instructions(paths: string[], budget: number, withheld?: (path: string) => boolean) {
  const seen = new Map<string, string>(),
    out: Record<string, unknown>[] = [];
  for (const path of new Set(paths)) {
    try {
      if (!fs.lstatSync(path, { throwIfNoEntry: false })) continue;
      const real = process.platform === "linux" ? fs.realpathSync.native(path) : path;
      check(!secret(path) && !secret(real) && !withheld?.(real) && (path === real || !withheld?.(path)));
      if (seen.has(real)) {
        out.push({ path, same_file_as: seen.get(real) });
        continue;
      }
      seen.set(real, path);
      if (budget < 32) {
        out.push({ path, omitted: "instruction budget exhausted" });
        continue;
      }
      const { data, partial } = read(real, 96000);
      check(!data.includes(0));
      const text = utf8(data, partial);
      const content = shorten(text, budget);
      out.push({ path, resolved_path: real, content, truncated: partial || content !== text });
      budget -= chars(content);
    } catch {
      out.push({ path, omitted: "instructions unreadable" });
    }
  }
  return out;
}
