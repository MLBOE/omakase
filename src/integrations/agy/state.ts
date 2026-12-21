import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { check, type Fields } from "../../core/types.js";
import { opened, fdPath } from "../../core/paths.js";
const root = () => join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "agy-approve-for-me");
export function log(row: Fields) {
  // The descriptor-relative append and POSIX ownership checks are Linux-only.
  if (process.platform !== "linux") return;
  const path = process.env.AGY_APPROVE_LOG || join(root(), "decisions.jsonl");
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const { O_WRONLY, O_APPEND, O_NONBLOCK, O_NOFOLLOW, O_CREAT } = fs.constants;
  opened(fs.realpathSync.native(dirname(path)), true, (fd) => {
    const file = `${fdPath(fd)}/${basename(path)}`;
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st) check(st.isFile() && st.nlink === 1);
    const out = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NONBLOCK | O_NOFOLLOW, 0o600);
    try {
      const info = fs.fstatSync(out);
      check(info.isFile() && info.nlink === 1 && info.uid === process.geteuid?.() && !(info.mode & 0o037));
      fs.writeSync(out, `${JSON.stringify({ time: new Date().toISOString(), ...row })}\n`);
    } finally {
      fs.closeSync(out);
    }
  });
}
