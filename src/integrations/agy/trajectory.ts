import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, parse, utf8, type Fields } from "../../core/types.js";
import { read } from "../../core/paths.js";
export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export interface RecordEntry extends Fields {
  type: string;
  step_index?: number;
  tool_calls?: Fields[];
}
/** Decode only the bounded native metadata fields used for call attribution. */
function fields(data: Uint8Array) {
  const values = new Map<number, number | Uint8Array>();
  let pos = 0;
  function integer() {
    let value = 0;
    for (let shift = 0; shift < 70; shift += 7) {
      const b = data[pos++];
      check(b !== undefined);
      value += (b & 127) * 2 ** shift;
      if (b < 128) return value;
    }
    throw Error("bad integer");
  }
  while (pos < data.length) {
    const tag = integer(),
      wire = tag % 8,
      key = Math.floor(tag / 8);
    check(key > 0 && [0, 1, 2, 5].includes(wire));
    if (wire === 0) {
      values.set(key, integer());
      continue;
    }
    const length = wire === 2 ? integer() : wire === 1 ? 8 : 4;
    check(pos + length <= data.length);
    values.set(key, data.subarray(pos, pos + length));
    pos += length;
  }
  function blob(k: number) {
    const v = values.get(k);
    check(v instanceof Uint8Array);
    return v;
  }
  return {
    number: (k: number) => values.get(k),
    child: (k: number) => fields(blob(k)),
    text: (k: number) => utf8(blob(k)),
  };
}
function signature(path: string) {
  const st = fs.lstatSync(path, { throwIfNoEntry: false, bigint: true });
  if (!st) return;
  check(st.isFile() && st.nlink === 1n);
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs];
}
/** SQLite may create shared-memory sidecars even in read-only mode. Query a
 * private stable copy including committed WAL pages, never the original. */
export async function snapshot(path: string, conversation: string) {
  const real = fs.realpathSync.native(path);
  const sources = [real, `${real}-wal`],
    before = sources.map(signature);
  check(before[0] && before.reduce((n, s) => n + Number(s?.[2] ?? 0), 0) <= 64 * 1024 * 1024);
  const dir = fs.mkdtempSync(join(tmpdir(), "omakase-db-"));
  try {
    const copy = join(dir, "snapshot.db");
    for (const [i, st] of before.entries()) {
      if (!st) continue;
      const { data, partial } = read(sources[i], Number(st[2]));
      check(!partial && data.length === Number(st[2]));
      fs.writeFileSync(copy + (i ? "-wal" : ""), data, { mode: 0o600, flag: "wx" });
    }
    check(isDeepStrictEqual(before, sources.map(signature)));
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN");
      const ids = db.prepare("SELECT trajectory_id,cascade_id FROM trajectory_meta LIMIT 2").all();
      check(ids.length === 1 && ids[0].cascade_id === conversation);
      const rows = [];
      let total = 0;
      for (const row of db
        .prepare(
          "SELECT idx,step_type,status,metadata FROM steps WHERE length(metadata)<=1048576 LIMIT 10001",
        )
        .iterate()) {
        check(row.metadata instanceof Uint8Array && typeof row.idx === "number");
        total += row.metadata.length;
        check(total <= 4194304 && rows.length < 10000);
        rows.push({ step_type: row.step_type, status: row.status, idx: row.idx, metadata: row.metadata });
      }
      return { trajectory: ids[0].trajectory_id, rows };
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
/** Only give a separate trajectory identity to a planner and result that
 * uniquely agree on retained IDs, timestamp, step, tool and exact arguments. */
export async function attribute(
  path: string,
  records: RecordEntry[],
  outcome: (name: unknown, r: RecordEntry) => string | undefined,
) {
  const verified = new Set<RecordEntry>();
  try {
    const match = /^(.*)\/brain\/([0-9a-f-]{36})\/\.system_generated\/logs\/transcript_full\.jsonl$/.exec(
      path,
    );
    if (!match || !uuid.test(match[2])) return verified;
    const { trajectory, rows } = await snapshot(join(match[1], "conversations", `${match[2]}.db`), match[2]);
    const index = new Map<string, RecordEntry[]>();
    for (const r of records) {
      const key = `${r.step_index}/${r.created_at}`;
      const list = index.get(key) ?? [];
      list.push(r);
      index.set(key, list);
    }
    const planners = new Map<number, RecordEntry>();
    const tools = new Map<number, { name: string; args: unknown; entries: RecordEntry[] }>();
    for (const row of rows) {
      const f = fields(row.metadata),
        id = f.child(20);
      if (id.text(1) !== trajectory || id.text(4) !== match[2] || (id.number(2) ?? 0) !== row.idx) continue;
      const stamp = new Date(Number(f.child(1).number(1)) * 1000).toISOString().replace(".000Z", "Z");
      const entries = index.get(`${row.idx}/${stamp}`);
      if (!entries?.length) continue;
      if (row.step_type === 15) {
        if (entries.length === 1 && entries[0].type === "PLANNER_RESPONSE") planners.set(row.idx, entries[0]);
        continue;
      }
      if (!f.number(4)) continue;
      const terminal = new Map([
        [3, "DONE"],
        [6, "CANCELED"],
        [7, "ERROR"],
      ]).get(Number(row.status));
      if (
        !terminal ||
        entries.some((r) => r.type !== "GENERIC" || (r.status !== "RUNNING" && r.status !== terminal))
      )
        continue;
      const tool = f.child(4),
        name = tool.text(2),
        done = entries.filter((r) => r.status !== "RUNNING");
      if (
        !tool.text(1) ||
        new Set(done.map((r) => outcome(name, r))).size > 1 ||
        (done.length && entries.at(-1)?.status === "RUNNING")
      )
        continue;
      tools.set(row.idx, { entries, name, args: parse(tool.text(3)) });
    }
    const claims = new Map<number, RecordEntry[]>();
    for (const [s, r] of planners)
      for (const [i, c] of (r.tool_calls ?? []).entries()) {
        const idx = s + 1 + i,
          t = tools.get(idx);
        if (t && c.name === t.name && isDeepStrictEqual(c.args, t.args))
          claims.set(idx, [...(claims.get(idx) ?? []), r]);
      }
    for (const [i, list] of claims)
      if (list.length === 1) {
        verified.add(list[0]);
        for (const r of tools.get(i)?.entries ?? []) verified.add(r);
      }
  } catch {
    verified.clear();
  }
  return verified;
}
