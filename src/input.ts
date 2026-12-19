import { check, utf8, parse } from "./core/types.js";
export async function stdin(limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    check(size <= limit);
    chunks.push(chunk);
  }
  return parse(utf8(Buffer.concat(chunks)));
}
