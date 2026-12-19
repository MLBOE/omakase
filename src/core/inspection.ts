import * as fs from "node:fs";
import { check, object, chars, utf8, type Fields, type ReviewRequest } from "./types.js";
import { paths, read, secret, opened, fdPath, hash, EvidenceError } from "./paths.js";
import type { Call } from "./wire.js";
// biome-ignore lint/suspicious/noControlCharactersInRegex: Unicode line separators include C0 file, group and record separators.
const lineBreak = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/g;
function lines(s: string) {
  const result: string[] = [];
  let offset = 0;
  for (const m of s.matchAll(lineBreak)) {
    const end = m.index + m[0].length;
    result.push(s.slice(offset, end));
    offset = end;
  }
  if (offset < s.length) result.push(s.slice(offset));
  return result;
}
interface Proposal {
  text: string;
  head: number;
  spans: [number, number][];
}
export function page(args: Fields, limit: number) {
  const proposed = new Map<string, Proposal>();
  let total = 0;
  function walk(v: unknown, pointer: string[]): unknown {
    if (Array.isArray(v)) return v.map((item, i) => walk(item, [...pointer, String(i)]));
    if (object(v))
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, walk(x, [...pointer, encodeURIComponent(k)])]),
      );
    if (typeof v !== "string" || chars(v) <= limit) return v;
    total += chars(v);
    check(total <= 512 * 1024);
    const path = `proposed://${pointer.join("/")}`;
    proposed.set(path, { text: v, head: limit, spans: [] });
    let left = limit,
      line = 1;
    const parts = lines(v);
    for (const part of parts) {
      const n = chars(part);
      if (left < n) break;
      left -= n;
      line++;
    }
    return {
      inline_head: Array.from(v).slice(0, limit).join(""),
      view_path: path,
      total_chars: chars(v),
      total_lines: parts.length,
      continue_at: { StartLine: line, StartChar: left + 1 },
    };
  }
  const shown = walk(args, []) as Fields;
  return { proposed, shown };
}
export function incomplete(map: Map<string, Proposal>) {
  const fields: string[] = [];
  for (const [path, p] of map) {
    let offset = p.head;
    for (const [a, b] of p.spans.sort((x, y) => x[0] - y[0])) {
      if (a > offset) break;
      offset = Math.max(offset, b);
    }
    if (offset < chars(p.text)) fields.push(decodeURIComponent(path.slice(11).split("/")[0]));
  }
  return fields;
}
function directory(path: string) {
  return opened(path, true, (fd) => {
    const dir = fs.opendirSync(fdPath(fd));
    try {
      const entries = [];
      while (entries.length < 200) {
        const e = dir.readSync();
        if (!e) return { path, entries, truncated: false };
        entries.push({
          name: e.name,
          kind: e.isSymbolicLink()
            ? "symlink"
            : e.isDirectory()
              ? "directory"
              : e.isFile()
                ? "file"
                : "special",
        });
      }
      return { path, entries, truncated: !!dir.readSync() };
    } finally {
      dir.closeSync();
    }
  });
}
const inspectionErrors = {
  withheld: "Requested evidence was withheld.",
  not_regular: "Requested path is not a regular file.",
  not_directory: "Requested path is not a directory.",
  binary: "Requested file is not UTF-8 text.",
  invalid_range: "Requested line or character range is invalid.",
  invalid_request: "Invalid evidence request.",
} as const;
export function inspectionError(error: unknown) {
  if (error instanceof EvidenceError) return inspectionErrors[error.causeCode];
  if (object(error) && error.code === "ENOENT") return "Requested evidence was not found.";
  return "Requested evidence could not be read safely.";
}
/** Return a result builder so byte fitting never reopens a path or counts an undelivered page. */
export function inspect(req: ReviewRequest, cwd: string, proposals: Map<string, Proposal>, call: Call) {
  const arg = call.args;
  if (typeof arg.Path !== "string" || !arg.Path) throw new EvidenceError("invalid_request");
  const prop = proposals.get(arg.Path);
  let path = arg.Path,
    alias = false;
  if (!prop) {
    if (path.startsWith("proposed://")) throw new EvidenceError("invalid_request");
    const { raw, real } = paths(cwd, path);
    if (secret.test(raw) || secret.test(real) || req.withheld?.(real)) throw new EvidenceError("withheld");
    path = real;
    alias = raw !== real;
  }
  if (call.name === "list_dir") {
    if (prop || Object.keys(arg).length !== 1) throw new EvidenceError("invalid_request");
    const result = directory(path);
    return () => ({ result });
  }
  if (call.name !== "view_file" || Object.keys(arg).some((k) => !["Path", "StartLine", "StartChar", "EndLine"].includes(k)))
    throw new EvidenceError("invalid_request");
  const { StartLine: start = 1, StartChar: column = 1, EndLine: end = Number.MAX_SAFE_INTEGER } = arg;
  if (typeof start !== "number" || typeof column !== "number" || typeof end !== "number" ||
    ![start, column, end].every(Number.isSafeInteger) || start < 1 || column < 1 || end < start)
    throw new EvidenceError("invalid_range");
  const { data, partial } = prop
    ? { data: Buffer.from(prop.text), partial: false }
    : read(path, 4 * 1024 * 1024);
  if (data.includes(0)) throw new EvidenceError("binary");
  const digest = partial ? null : hash(data);
  const notice = !alias && !prop && digest ? req.notice?.(path, digest, data.length) : undefined;
  if (notice) return () => ({ result: { path, sha256: digest, notice } });
  let text: string;
  try {
    text = utf8(data, partial);
  } catch {
    throw new EvidenceError("binary");
  }
  const parts = lines(text);
  if (partial) {
    parts.pop();
    if (start > parts.length) throw new EvidenceError("invalid_range");
  }
  if (column > 1 && (start > parts.length || column > chars(parts[start - 1])))
    throw new EvidenceError("invalid_range");
  const offset = prop ? chars(parts.slice(0, start - 1).join("")) + column - 1 : 0;
  const selected = parts.slice(start - 1, Math.min(end, start + 1599));
  if (selected.length && column > 1)
    selected[0] = Array.from(selected[0])
      .slice(column - 1)
      .join("");
  const totalLines = parts.length;
  const lineBytes = selected.map((s) => Buffer.byteLength(s));
  return (limit: number) => {
    let content = "",
      last = start - 1,
      nextChar: number | undefined;
    for (const [i, line] of selected.entries()) {
      if (lineBytes[i] > limit) {
        if (i === 0) {
          content = utf8(Buffer.from(line).subarray(0, limit), true);
          check(content);
          last = start;
          nextChar = column + chars(content);
        }
        break;
      }
      content += line;
      limit -= lineBytes[i];
      last++;
    }
    const next = nextChar ? start : last < totalLines || partial ? last + 1 : null;
    return {
      result: {
        path,
        StartLine: start,
        EndLine: last,
        StartChar: column,
        content,
        total_lines: partial ? null : totalLines,
        sha256: digest,
        truncated: next !== null,
        next_line: next,
        next_char: nextChar,
        line_continues: !!nextChar,
      },
      commit: () => prop?.spans.push([offset, offset + chars(content)]),
    };
  };
}
