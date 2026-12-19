import * as http from "node:http";
import * as https from "node:https";
import type { Backend } from "./config.js";
import { type Fields, check, object, parse, utf8 } from "./types.js";
import { tools } from "./tools.js";
export interface Call {
  name: string;
  args: Fields;
  id?: string;
}
export interface Reply {
  message: Fields;
  calls: Call[];
  empty: boolean;
}
export function encode(b: Backend, system: string, context: Fields) {
  const text = JSON.stringify(context);
  return b.wire === "openai"
    ? ([
        { role: "system", content: system },
        { role: "user", content: text },
      ] as Fields[])
    : ([{ role: "user", parts: [{ text }] }] as Fields[]);
}
export function payload(b: Backend, system: string, history: Fields[], final: boolean) {
  const offered = final ? tools.slice(-1) : tools;
  if (b.wire === "openai")
    return {
      model: b.model,
      temperature: 0,
      stream: false,
      messages: history,
      tools: offered.map((fn) => ({ type: "function", function: fn })),
      tool_choice: "required",
    };
  return {
    systemInstruction: { parts: [{ text: system }] },
    contents: history,
    generationConfig: { temperature: 0 },
    tools: [{ functionDeclarations: offered }],
    toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: offered.map((t) => t.name) } },
  };
}
export function decode(wire: Backend["wire"], raw: unknown): Reply {
  check(object(raw));
  const ai = wire === "openai";
  const choices = ai ? raw.choices : raw.candidates;
  check(Array.isArray(choices) && choices.length === 1 && object(choices[0]));
  const choice: Fields = choices[0],
    incoming = ai ? choice.message : choice.content;
  check(object(incoming));
  const message = { ...incoming };
  const calls: Call[] = [],
    ids = new Set<string>();
  let empty = false;
  if (ai) {
    check(
      !message.refusal &&
        (message.role === undefined || message.role === "assistant") &&
        (choice.finish_reason == null ||
          (typeof choice.finish_reason === "string" &&
            !["length", "content_filter", "refusal"].includes(choice.finish_reason))),
    );
    const list = message.tool_calls ?? [];
    check(Array.isArray(list));
    for (const c of list) {
      check(
        object(c) &&
          (c.type === undefined || c.type === "function") &&
          typeof c.id === "string" &&
          c.id &&
          !ids.has(c.id) &&
          object(c.function) &&
          typeof c.function.name === "string" &&
          typeof c.function.arguments === "string",
      );
      ids.add(c.id);
      const args = parse(c.function.arguments);
      check(object(args));
      calls.push({ id: c.id, name: c.function.name, args });
    }
    message.role = "assistant";
    if (list.length) message.tool_calls = list.map((call) => ({ ...call, type: "function" }));
    empty =
      !list.length &&
      choice.finish_reason === "stop" &&
      (message.content === null || message.content === "") &&
      Object.keys(message).every((k) => ["role", "content", "tool_calls", "refusal"].includes(k));
  } else {
    check(
      message.role === "model" &&
        (choice.finishReason === undefined || choice.finishReason === "STOP") &&
        !(object(raw.promptFeedback) && raw.promptFeedback.blockReason),
    );
    check(Array.isArray(message.parts));
    for (const p of message.parts) {
      check(object(p));
      if (!("functionCall" in p)) continue;
      const c = p.functionCall;
      check(object(c) && typeof c.name === "string" && object(c.args));
      if (c.id !== undefined) {
        check(typeof c.id === "string" && c.id && !ids.has(c.id));
        ids.add(c.id);
      }
      calls.push({ name: c.name, args: c.args, id: c.id as string | undefined });
    }
    empty =
      choice.finishReason === "STOP" &&
      Object.keys(message).length === 2 &&
      message.parts.every((p) => p.text === "" && Object.keys(p).length === 1);
  }
  return { message, calls, empty };
}
export function exchange(wire: Backend["wire"], reply: Reply, results: Fields[]): Fields[] {
  const { message, calls } = reply;
  if (wire === "openai")
    return [
      ...(message.content || calls.length ? [message] : []),
      ...results.map((r, i) => ({ role: "tool", tool_call_id: calls[i].id, content: JSON.stringify(r) })),
    ];
  const output = Array.isArray(message.parts) && message.parts.length ? [message] : [];
  if (results.length)
    output.push({
      role: "user",
      parts: results.map((response, i) => ({
        functionResponse: { name: calls[i].name, id: calls[i].id, response },
      })),
    });
  return output;
}
/** One HTTP attempt. No automatic redirects, transparent decompression or retries. */
export function send(
  b: Backend,
  body: string,
  signal: AbortSignal,
  timeout: number,
): Promise<{ status: number; data: Buffer }> {
  const transport = b.url.startsWith("https:") ? https : http;
  const agent = new transport.Agent({ proxyEnv: process.env });
  return new Promise<{ status: number; data: Buffer }>((resolve, reject) => {
    const post = transport.request;
    const req = post(
      b.url,
      {
        method: "POST",
        signal,
        agent,
        timeout,
        ca: b.ca,
        headers: {
          ...b.headers,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 1048576) res.destroy(Error("response limit"));
          else chunks.push(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, data: Buffer.concat(chunks) }));
      },
    );
    req.on("error", reject);
    req.end(body);
  }).finally(() => agent.destroy());
}
export function response(data: Buffer) {
  return parse(utf8(data));
}
