import * as fs from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { type Fields, check, parse, object, utf8 } from "../../core/types.js";
import { opened, fdPath, hash } from "../../core/paths.js";
import { uuid } from "./trajectory.js";
const root = () => join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "agy-approve-for-me");
export function log(row: Fields) {
  const path = process.env.AGY_APPROVE_LOG || join(root(), "decisions.jsonl");
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const { O_WRONLY, O_APPEND, O_NONBLOCK, O_NOFOLLOW, O_CREAT } = fs.constants;
  opened(dirname(path), true, (fd) => {
    const file = `${fdPath(fd)}/${path.split("/").at(-1)}`;
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st) check(st.isFile() && st.nlink === 1);
    const out = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NONBLOCK | O_NOFOLLOW, 0o600);
    try {
      const info = fs.fstatSync(out);
      check(info.isFile() && info.nlink === 1 && info.uid === process.geteuid?.() && !(info.mode & 0o077));
      fs.writeSync(out, `${JSON.stringify({ time: new Date().toISOString(), ...row })}\n`);
    } finally {
      fs.closeSync(out);
    }
  });
}
interface Entry {
  sha256: string;
  size: number;
  recorded_at: number;
}
const ttl = 7 * 86400;
const now = () => Date.now() / 1000;
function load(file: string, conversation: string) {
  const files: Record<string, Entry> = {};
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const s = fs.fstatSync(fd);
      check(
        s.isFile() && s.size <= 524288 && s.nlink === 1 && s.uid === process.geteuid?.() && !(s.mode & 0o077),
      );
      const buf = Buffer.alloc(s.size + 1);
      check(fs.readSync(fd, buf) === s.size);
      const state = parse(utf8(buf.subarray(0, s.size)));
      check(
        object(state) &&
          Object.keys(state).length === 3 &&
          state.version === 1 &&
          state.conversation === conversation &&
          object(state.files) &&
          Object.keys(state.files).length <= 64,
      );
      for (const [key, value] of Object.entries(state.files)) {
        check(key.length <= 4096 && resolve(key) === key && object(value) && Object.keys(value).length === 3);
        const { sha256, size, recorded_at } = value;
        check(
          typeof sha256 === "string" &&
            /^[0-9a-f]{64}$/.test(sha256) &&
            typeof size === "number" &&
            Number.isInteger(size) &&
            size >= 0 &&
            size <= 2097152 &&
            typeof recorded_at === "number" &&
            recorded_at <= now() + 60,
        );
        if (now() - recorded_at < ttl) files[key] = { sha256, size, recorded_at };
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return {} as Record<string, Entry>;
  }
  return files;
}
export function reuse(conversation: unknown) {
  if (typeof conversation !== "string" || !uuid.test(conversation)) return;
  const id = conversation,
    dir = join(root(), "reviewed-files"),
    shown = new Set<string>();
  function access<T>(fn: (fd: number, file: string) => T) {
    return opened(dir, true, (fd, s) => {
      check(s.uid === process.geteuid?.() && !(s.mode & 0o077));
      return fn(fd, `${fdPath(fd)}/${id}.json`);
    });
  }
  return {
    notice(path: string, digest: string, size: number) {
      if (shown.has(path) || size < 512) return;
      try {
        const entry = access((_, file) => load(file, id)[path]);
        if (entry?.sha256 === digest && entry.size === size) {
          shown.add(path);
          return "Verified identical bytes to a complete write approved in this conversation. This is evidence of content only. Judge the new action independently. Request again to see the bytes.";
        }
      } catch {
        return;
      }
    },
    record(path: string, args: Fields, deadline: number) {
      if (
        typeof args.Content !== "string" ||
        args.Content.includes("\0") ||
        ![undefined, false].includes(args.Append as false) ||
        ![undefined, true, false].includes(args.Overwrite as boolean) ||
        Object.keys(args).some(
          (k) => !["Path", "TargetFile", "Content", "Append", "Overwrite"].includes(k),
        ) ||
        performance.now() + 500 >= deadline
      )
        return;
      const size = Buffer.byteLength(args.Content),
        sha256 = hash(args.Content);
      if (size > 2097152) return;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      access((fd, file) => {
        // The inherited descriptor shares its open file description with this
        // process. Closing the directory releases flock even on a failed rename.
        const wait = Math.min(2000, deadline - performance.now() - 250);
        if (
          wait < 1 ||
          spawnSync("/usr/bin/flock", ["-x", "-w", String(wait / 1000), "3"], {
            stdio: ["ignore", "ignore", "ignore", fd],
            timeout: Math.ceil(wait) + 100,
          }).status !== 0
        )
          return;
        const files = load(file, id);
        files[path] = { size, sha256, recorded_at: now() };
        const entries = Object.entries(files)
          .sort((a, b) => b[1].recorded_at - a[1].recorded_at)
          .slice(0, 64);
        const raw = JSON.stringify({ version: 1, conversation: id, files: Object.fromEntries(entries) });
        check(Buffer.byteLength(raw) <= 524288);
        const tmp = `${file}.${randomUUID()}`;
        try {
          fs.writeFileSync(tmp, raw, { mode: 0o600, flag: "wx" });
          fs.renameSync(tmp, file);
        } finally {
          fs.rmSync(tmp, { force: true });
        }
        const base = fdPath(fd);
        const list = fs
          .readdirSync(base)
          .filter((f) => f.endsWith(".json") && uuid.test(f.slice(0, -5)))
          .map((f) => ({ f: `${base}/${f}`, t: fs.lstatSync(`${base}/${f}`).mtimeMs }))
          .sort((a, b) => b.t - a.t);
        for (const [i, x] of list.entries())
          if (i >= 256 || Date.now() - x.t > ttl * 1000) fs.unlinkSync(x.f);
      });
    },
  };
}
