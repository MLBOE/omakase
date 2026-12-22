// One detached append. Only this process touches the audit destination.
import { stdin } from "../input.js";
import { project, type Message } from "./audit.js";
import * as fs from "node:fs";
import { basename, dirname } from "node:path";
import { check } from "./types.js";
import { auditPath, paths, opened, fdPath } from "./paths.js";

try {
  const path = auditPath();
  const row = JSON.stringify(project((await stdin(16384)) as Message));
  check(path && row && !row.includes("\n") && Buffer.byteLength(row) < 4096);
  check(paths("/", dirname(path)).real === dirname(path));
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const { O_WRONLY, O_APPEND, O_NONBLOCK, O_NOFOLLOW, O_CREAT } = fs.constants;
  opened(dirname(path), true, (fd) => {
    const file = `${fdPath(fd)}/${basename(path)}`;
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st) check(st.isFile() && st.nlink === 1);
    const out = fs.openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NONBLOCK | O_NOFOLLOW, 0o600);
    try {
      const info = fs.fstatSync(out);
      check(info.isFile() && info.nlink === 1 && info.uid === process.geteuid?.() && !(info.mode & 0o037));
      fs.writeSync(out, `${row}\n`);
    } finally {
      fs.closeSync(out);
    }
  });
} catch {}
