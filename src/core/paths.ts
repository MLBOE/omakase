export const secret =
  /(^|[/~])\.ssh(\/|$)|id_(rsa|dsa|ecdsa|ed25519)|\.aws\/|\.gnupg|\.netrc|\.git-credentials|\.pgpass|(^|\/)\.env(\.|$)|\.env$|\/etc\/(shadow|gshadow|sudoers)|\.kube\/config|\.docker\/config|\.config\/(gh|gcloud|rclone)\/|(^|\/)\.(npmrc|pypirc)$|(^|\/)auth\.json$|(^|\/)(logins\.json|key[34]\.db)$|\.pem$|\.key$|\.password-store|_history$|^\/proc\/(\d+|self|thread-self)\/|login data|(^|\/)\.?(secrets?|tokens?|credentials?|creds|passwords?|passwd|api[-_]?keys?|private[-_]?keys?|cookies|keyrings?)\/|(^|\/)([^/]*[-_.])?(secrets?|tokens?|credentials?|creds|passwords?|passwd|api[-_]?keys?|private[-_]?keys?|cookies|keyrings?)(\.[^./]+)?$/i;
import * as fs from "node:fs";
import { resolve, dirname, join, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { check, utf8, shorten, chars } from "./types.js";
export const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export function under(p: string, root: string) {
  return p === root || p.startsWith(root === "/" ? "/" : `${root}/`);
}
/** Preserve symlink/.. semantics, including for a missing leaf. */
export function paths(cwd: string, name: string) {
  check(isAbsolute(cwd) && name && name.length <= 4096 && !name.includes("\0"));
  const expanded = name === "~" || name.startsWith("~/") ? homedir() + name.slice(1) : name;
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
  constructor(readonly causeCode: "withheld" | "not_regular" | "not_directory" | "binary" | "invalid_range" | "invalid_request") {
    super(causeCode);
  }
}
interface FileReadChecks {
  allowLinks?: boolean;
  allowAppend?: boolean;
}
export function fdPath(fd: number) {
  return `/proc/self/fd/${fd}`;
}
/** Linux descriptor-relative traversal. The final object must still identify
 * the canonical path. A renamed component, link or special file fails closed. */
export function opened<T>(
  path: string,
  directory: boolean,
  fn: (fd: number, info: fs.Stats) => T,
  { allowLinks = false, allowAppend = false }: FileReadChecks = {},
): T {
  check(isAbsolute(path) && resolve(path) === path);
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
      if (!dir && !allowLinks && before.nlink !== 1) throw new EvidenceError("withheld");
      const next = fs.openSync(child, (ancestor ? O_PATH : O_RDONLY) | O_NONBLOCK | O_NOFOLLOW | (dir ? O_DIRECTORY : 0));
      fs.closeSync(fd);
      fd = next;
      const after = fs.fstatSync(fd);
      check(after.ino === before.ino && after.dev === before.dev);
    }
    const st = fs.fstatSync(fd);
    if (directory && !st.isDirectory()) throw new EvidenceError("not_directory");
    if (!directory && !st.isFile()) throw new EvidenceError("not_regular");
    if (!directory && !allowLinks && st.nlink !== 1) throw new EvidenceError("withheld");
    check(fs.readlinkSync(fdPath(fd)) === path);
    const result = fn(fd, st);
    check(fs.readlinkSync(fdPath(fd)) === path);
    if (!directory) {
      const end = fs.fstatSync(fd);
      if (!allowLinks && end.nlink !== 1) throw new EvidenceError("withheld");
      check((allowAppend && end.size > st.size) || (st.size === end.size && st.ctimeMs === end.ctimeMs));
    }
    return result;
  } finally {
    fs.closeSync(fd);
  }
}
export function read(path: string, limit: number, options: FileReadChecks & { tail?: boolean } = {}) {
  return opened(path, false, (fd, info) => {
    const offset = options.tail ? Math.max(0, info.size - limit) : 0;
    const buf = Buffer.alloc(Math.min(info.size - offset, limit));
    let used = 0;
    while (used < buf.length) {
      const n = fs.readSync(fd, buf, used, buf.length - used, offset + used);
      if (!n) break;
      used += n;
    }
    check(used === buf.length);
    return { data: buf, partial: info.size > limit };
  }, options);
}
export function textFile(path: string, limit: number, checks?: FileReadChecks) {
  const { data, partial } = read(path, limit, checks);
  check(!partial && !data.includes(0));
  return utf8(data);
}
export function instructions(paths: string[], budget: number, withheld?: (path: string) => boolean) {
  const seen = new Map<string, string>(),
    out: Record<string, unknown>[] = [];
  for (const path of new Set(paths)) {
    try {
      if (!fs.lstatSync(path, { throwIfNoEntry: false })) continue;
      const real = fs.realpathSync.native(path);
      if (seen.has(real)) {
        out.push({ path, same_file_as: seen.get(real) });
        continue;
      }
      seen.set(real, path);
      check(!secret.test(path) && !secret.test(real) && !withheld?.(real));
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
