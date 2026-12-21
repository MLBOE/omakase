import * as http from "node:http";
import * as https from "node:https";
import type { Backend } from "./config.js";
import { type Fields, bytes, check, object, parse, utf8 } from "./types.js";
import { tools } from "./tools.js";
export interface Call {
  name: string;
  args: Fields;
  id?: string;
}
export interface Reply {
  /** One assistant message or the ordered output items needed for stateless Responses replay. */
  message: Fields | Fields[];
  calls: Call[];
  empty: boolean;
}
export const geminiRoot = "https://generativelanguage.googleapis.com";
/** Render the validated provider base and credential for one review. */
export function route(
  provider: Backend["wire"] | "gemini",
  root: string,
  model: string,
  key: string,
): Pick<Backend, "wire" | "headers" | "url"> {
  const direct = provider === "gemini";
  const wire = direct ? "genai" : provider;
  return {
    wire,
    headers: direct ? { "x-goog-api-key": key } : { Authorization: `Bearer ${key}` },
    url:
      root +
      (wire === "openai"
        ? "/v1/chat/completions"
        : wire === "openai-responses"
          ? "/v1/responses"
          : `/v1beta/models/${encodeURIComponent(model)}:generateContent`),
  };
}
export function userMessage(wire: Backend["wire"], text: string): Fields {
  return wire === "genai" ? { role: "user", parts: [{ text }] } : { role: "user", content: text };
}
/** OpenAI embeds serialized result JSON in a string. Gemini embeds the object directly. */
export function resultBytes(wire: Backend["wire"], result: Fields) {
  return bytes(wire === "genai" ? result : JSON.stringify(result));
}
export function encode(b: Backend, system: string, context: Fields): Fields[] {
  const user = userMessage(b.wire, JSON.stringify(context));
  return b.wire === "openai" ? [{ role: "system", content: system }, user] : [user];
}
export function payload(b: Backend, system: string, history: Fields[], final: boolean) {
  const offered = final ? tools.slice(-1) : tools;
  if (b.wire === "openai-responses")
    return {
      model: b.model,
      instructions: system,
      input: history,
      store: false,
      include: ["reasoning.encrypted_content"],
      // Keep view_file's optional paging parameters optional.
      tools: offered.map((fn) => ({ type: "function", ...fn, strict: false })),
      tool_choice: "required",
    };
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
function decodeResponses(raw: Fields, history: Fields[]): Reply {
  check(
    raw.status === "completed" &&
      raw.error == null &&
      raw.incomplete_details == null &&
      raw.refusal == null &&
      Array.isArray(raw.output),
  );
  const message: Fields[] = [],
    calls: Call[] = [];
  const ids = new Set(history.filter((item) => item.type === "function_call").map((item) => item.call_id));
  for (const item of raw.output) {
    check(
      object(item) &&
        (item.status === undefined || item.status === "completed") &&
        item.error == null &&
        item.refusal == null,
    );
    const { type, id, status } = item;
    check(id === undefined || (typeof id === "string" && id.trim()));
    if (type === "function_call") {
      const { call_id, name, arguments: encoded } = item;
      check(
        typeof call_id === "string" &&
          call_id.trim() &&
          !ids.has(call_id) &&
          typeof name === "string" &&
          name.trim() &&
          typeof encoded === "string",
      );
      ids.add(call_id);
      const args = parse(encoded);
      check(object(args));
      calls.push({ id: call_id, name, args });
      message.push({ type, id, status, call_id, name, arguments: encoded });
    } else if (type === "reasoning") {
      const { encrypted_content, summary = [] } = item;
      check(Array.isArray(summary) && (encrypted_content == null || typeof encrypted_content === "string"));
      message.push({
        type,
        id,
        status,
        encrypted_content,
        summary: summary.map((part) => {
          check(object(part) && part.type === "summary_text" && typeof part.text === "string");
          return { type: part.type, text: part.text };
        }),
      });
    } else {
      const { role, phase, content } = item;
      check(type === "message" && role === "assistant" && Array.isArray(content));
      check(phase == null || phase === "commentary" || phase === "final_answer");
      message.push({
        type,
        id,
        status,
        role,
        phase,
        content: content.map((part) => {
          check(object(part) && part.type === "output_text" && typeof part.text === "string");
          return { type: part.type, text: part.text, annotations: [] };
        }),
      });
    }
  }
  return { message, calls, empty: !message.length };
}
export function decode(wire: Backend["wire"], raw: unknown, history: Fields[]): Reply {
  check(object(raw));
  if (wire === "openai-responses") return decodeResponses(raw, history);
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
  if (Array.isArray(message)) {
    for (const item of message)
      if (item.type === "reasoning")
        check(typeof item.encrypted_content === "string" && item.encrypted_content.trim());
    return [
      ...message,
      ...results.map((r, i) => ({
        type: "function_call_output",
        call_id: calls[i].id,
        output: JSON.stringify(r),
      })),
    ];
  }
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
