import { dirname, join, basename, sep } from "node:path";
import { lstatSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isAuditPath, read } from "../../core/paths.js";
import { parse, utf8, object, chars, shorten, type Fields, type Limits } from "../../core/types.js";
import { selectTurns } from "../../core/turns.js";

export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
interface RecordEntry extends Fields {
  type: string;
  step_index?: number;
  tool_calls?: Fields[];
}

// Host history is a source of curated evidence only. Protect nonstandard transcript
// paths too, including resolved symlinks and Linux hard links to a known transcript.
function privatePath(path: string) {
  return process.platform === "linux" ? path : path.normalize("NFC").toLowerCase();
}
function fileId(path: string) {
  if (process.platform !== "linux") return;
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return st && `${st.dev}:${st.ino}`;
}
function transcript(path: string, withheld: Set<string>) {
  const records: RecordEntry[] = [];
  let gaps = false;
  if (path) withheld.add(privatePath(path));
  try {
    if (isAuditPath(path)) throw Error();
    const real = process.platform === "linux" ? realpathSync.native(path) : path;
    if (real !== path && isAuditPath(real)) throw Error();
    withheld.add(privatePath(real));
    const id = fileId(real);
    if (id) withheld.add(id);
    const { data, partial } = read(real, 4194304, true);
    const boundary = data.indexOf(10);
    let start = partial ? (boundary < 0 ? data.length : boundary + 1) : 0;
    while (start < data.length) {
      const next = data.indexOf(10, start);
      const end = next < 0 ? data.length : next;
      const bytes = data.subarray(start, end);
      start = end + 1;
      try {
        const line = utf8(bytes);
        if (!line.trim()) continue;
        const r = parse(line);
        if (
          !object(r) ||
          typeof r.type !== "string" ||
          (r.tool_calls !== undefined && (!Array.isArray(r.tool_calls) || !r.tool_calls.every(object)))
        )
          throw Error();
        records.push(r as RecordEntry);
      } catch {
        gaps = true;
        records.push({ type: "UNKNOWN" });
      }
    }
    return { records, startOmitted: partial, gaps, available: true };
  } catch {
    return { records: [], startOmitted: true, gaps: false, available: false };
  }
}
function genuineTurns(records: RecordEntry[]) {
  return records.flatMap((r, index) =>
    r.type === "USER_INPUT" &&
    [undefined, null, "USER", "USER_EXPLICIT"].includes(r.source as string) &&
    typeof r.content === "string" &&
    r.content
      ? [{ index, text: r.content }]
      : [],
  );
}
function outcome(name: unknown, r: RecordEntry) {
  if (r.status === "RUNNING") return "running in the background, not finished";
  if (r.status === "CANCELED") return "canceled";
  if (r.status === "ERROR") return "error";
  if (r.status !== "DONE") return;
  const text = String(r.content ?? ""),
    code = /\bCommand exited with code (-?\d+)/.exec(text);
  if (name === "run_command")
    return code
      ? `exit ${code[1]}`
      : text.includes("output was truncated")
        ? "finished; exit status not shown"
        : undefined;
  return code ? undefined : "done";
}
function compact(x: unknown): unknown {
  if (typeof x === "string") return shorten(x, 4000);
  if (Array.isArray(x)) return x.map(compact);
  if (object(x))
    return Object.fromEntries(
      Object.entries(x)
        .filter(([k]) => k !== "toolSummary")
        .map(([k, v]) => [k, compact(v)]),
    );
  return x;
}
function steps(records: RecordEntry[], name: string, args: Fields) {
  const byStep = new Map<number, RecordEntry[]>(),
    claims = new Map<number, RecordEntry[]>();
  const planners = records.filter((r) => r.type === "PLANNER_RESPONSE");
  for (const r of records) {
    const s = r.step_index;
    if (typeof s !== "number" || !Number.isSafeInteger(s) || s < 0) continue;
    const group = byStep.get(s) ?? [];
    group.push(r);
    byStep.set(s, group);
    if (r.type === "PLANNER_RESPONSE")
      for (let i = 0; i < (r.tool_calls?.length ?? 0); i++) {
        const key = s + i + 1,
          list = claims.get(key) ?? [];
        list.push(r);
        claims.set(key, list);
      }
  }
  function completion(p: RecordEntry, i: number) {
    if (p.step_index === undefined) return;
    const key = p.step_index + i + 1;
    const group = byStep.get(key) ?? [];
    if (claims.get(key)?.length !== 1) return;
    if (new Set(group.map((r) => r.created_at)).size !== 1 || group.some((r) => r.type !== "GENERIC")) return;
    const finished = group.filter((r) => r.status !== "RUNNING");
    if (new Set(finished.map((r) => outcome(p.tool_calls?.[i].name, r))).size > 1) return;
    return finished.at(-1) ?? group.at(-1);
  }
  const actions: Fields[] = [];
  for (const planner of planners) {
    const calls = planner.tool_calls ?? [];
    const current =
      planner === planners.at(-1) &&
      calls.some(
        (c, i) =>
          c.name === name &&
          isDeepStrictEqual(c.args, args) &&
          !["DONE", "ERROR", "CANCELED"].includes(String(completion(planner, i)?.status)),
      );
    for (const [i, c] of calls.entries()) {
      const r = completion(planner, i),
        result = r && outcome(c.name, r);
      if (current && (!result || r?.status === "RUNNING")) continue;
      const entry = {
        tool: c.name,
        args: compact(c.args ?? {}),
        result: result ?? "execution not confirmed",
      };
      if (chars(JSON.stringify(entry)) > 8000) entry.args = shorten(JSON.stringify(c.args ?? {}), 4000);
      actions.push(entry);
    }
  }
  function prose(index: number) {
    const last = records[index].step_index;
    if (last === undefined || byStep.get(last)?.length !== 1) return;
    let expected = last;
    const seen = new Set<number>(),
      allowed = new Set<number>();
    for (let i = index - 1; i >= 0; i--) {
      const r = records[i],
        s = r.step_index;
      if (s === undefined) return;
      if (r.type === "GENERIC") {
        seen.add(s);
        continue;
      }
      if (
        r.type !== "PLANNER_RESPONSE" ||
        (r.source != null && r.source !== "MODEL") ||
        byStep.get(s)?.length !== 1 ||
        s + 1 + (r.tool_calls?.length ?? 0) !== expected
      )
        return;
      for (let k = s + 1; k < expected; k++) {
        if (claims.get(k)?.length !== 1 || (byStep.has(k) && !completion(r, k - s - 1))) return;
        allowed.add(k);
      }
      expected = s;
      if (r.content != null && typeof r.content !== "string") return;
      if (r.content?.trim()) return [...seen].every((n) => allowed.has(n)) ? r.content.trim() : undefined;
    }
  }
  return { actions, prose };
}
export function history(event: Fields, name: string, args: Fields) {
  const privateFiles = new Set<string>();
  const path = String(event.transcriptPath ?? ""),
    { records, startOmitted, gaps } = transcript(path, privateFiles);
  const { actions, prose } = steps(records, name, args);
  const delegated = !records.some((r) => r.type === "USER_INPUT");
  const first = records[0];
  const task =
    delegated &&
    !startOmitted &&
    first?.type === "SYSTEM_MESSAGE" &&
    (first.step_index ?? 0) === 0 &&
    typeof first.content === "string"
      ? shorten(
          /<SYSTEM_MESSAGE>\s*\n([\s\S]*?)<\/SYSTEM_MESSAGE>/.exec(first.content)?.[1]?.trim() ??
            first.content,
          12000,
        )
      : undefined;
  const id = String(event.rootConversationId ?? ""),
    own = dirname(dirname(dirname(path)));
  const root =
    delegated &&
    uuid.test(id) &&
    id !== event.conversationId &&
    basename(own) === event.conversationId &&
    path.endsWith(sep + join(".system_generated", "logs", "transcript_full.jsonl"))
      ? transcript(join(dirname(own), id, ".system_generated/logs/transcript_full.jsonl"), privateFiles)
      : undefined;
  // Never reintroduce a relayed or delegated turn through the unlabelled fallback.
  const fallback =
    !records.length && !(startOmitted && path) && !root && typeof event.lastUserInput === "string"
      ? event.lastUserInput
      : undefined;
  const localTurns = fallback ? [{ index: -1, text: fallback }] : genuineTurns(records);
  const rootTurns = root && genuineTurns(root.records);
  function withheld(candidate: string) {
    if (/(^|[\\/])transcript(_full)?\.jsonl$/i.test(candidate)) return true;
    if (/(^|[\\/])\.system_generated[\\/]logs([\\/]|$)/i.test(candidate)) return true;
    if (!privateFiles.size) return false;
    if (privateFiles.has(privatePath(candidate))) return true;
    const id = fileId(candidate);
    return id !== undefined && privateFiles.has(id);
  }
  function evidence(limits: Limits) {
    const user = selectTurns(localTurns, limits.user);
    const parent = rootTurns && selectTurns(rootTurns, limits.user);
    const recent: unknown[] = [],
      assistant: unknown[] = [];
    let room = limits.history;
    for (let i = actions.length - 1; i >= 0; i--) {
      room -= chars(JSON.stringify(actions[i]));
      if (room < 0) {
        recent.unshift(`[${i + 1} older calls omitted]`);
        break;
      }
      recent.unshift(actions[i]);
    }
    room = limits.assistant;
    for (const {
      turn: { index },
      position,
    } of user.shown.reverse()) {
      if (index < 0) continue;
      const text = prose(index);
      if (!text) continue;
      const size = chars(JSON.stringify(text));
      if (size > room || size > 12000)
        assistant.unshift(`[prose before user_turns ${position} omitted; referent unknown]`);
      else {
        room -= size;
        assistant.unshift({ user_turn_index: position, assistant_prose: text });
      }
    }
    return {
      user_turns: user.texts,
      transcript_start_omitted: startOmitted,
      transcript_gaps: gaps
        ? "Some transcript records were unreadable or incomplete; restrictions unknown."
        : undefined,
      recent_agent_actions: recent,
      preceding_assistant_context: assistant.length ? assistant : undefined,
      delegated_task: task,
      root_user_turns: parent?.texts,
      root_transcript: root
        ? !root.available
          ? "unavailable"
          : root.startOmitted || root.gaps || parent?.partial || !parent?.texts.length
            ? "partial; restrictions unknown"
            : "complete"
        : undefined,
    };
  }
  return { evidence, withheld };
}
