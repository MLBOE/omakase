import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { object, check, parse } from "./types.js";
import { textFile, hash } from "./paths.js";
export type Preset = "default" | "gpt" | "claude";
/** One resolved backend per review. Never serialize credentials into receipts. */
export interface Backend {
  wire: "genai" | "openai";
  url: string;
  headers: Record<string, string>;
  model: string;
  preset: Preset;
  ca?: string;
}
export const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
export function prompts(preset: Preset) {
  const asset = (name: string) => {
    const s = textFile(join(packageRoot, "prompts", `${name}.md`), 65536);
    check(s.trim());
    return s;
  };
  const policy = asset("policy");
  const system = `${(preset === "default" ? "" : asset(preset)) + policy + asset("inspection")}\n${asset("environment")}`;
  return {
    system,
    policyDigest: hash(policy),
    promptDigest: hash(system),
    mixed: asset("mixed"),
    nudge: asset("nudge"),
    final: asset("final"),
  };
}
export function backend(
  provider: string,
  model: string,
  key: string,
  base: string | undefined,
  preset: Preset,
): Backend {
  check(key && /^[!-~]+$/.test(key) && /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/.test(model));
  const direct = provider === "gemini";
  check(direct || provider === "genai" || provider === "openai");
  const root = direct ? "https://generativelanguage.googleapis.com" : base?.replace(/\/$/, "");
  check(root && (!direct || base === undefined));
  const m = /^(https?):\/\/([a-zA-Z0-9.-]+)(?::([0-9]{1,5}))?((?:\/[a-zA-Z0-9._~-]+)*)$/.exec(root);
  check(
    m?.[2].split(".").every((x) => x && x.length <= 63 && !x.startsWith("-") && !x.endsWith("-")) &&
      Number(m[3] ?? 443) > 0 &&
      Number(m[3] ?? 443) <= 65535 &&
      !m[4].split("/").some((x) => x === "." || x === "..") &&
      (m[1] === "https" || m[2] === "127.0.0.1"),
  );
  const wire = provider === "openai" ? "openai" : "genai";
  return {
    wire,
    model,
    preset,
    headers: direct ? { "x-goog-api-key": key } : { Authorization: `Bearer ${key}` },
    url:
      root +
      (wire === "openai"
        ? "/v1/chat/completions"
        : `/v1beta/models/${encodeURIComponent(model)}:generateContent`),
  };
}
export function configPath() {
  const path = process.env.OMAKASE_CONFIG ?? join(homedir(), ".config/omakase/config.json");
  check(isAbsolute(path) && !path.includes("\0"));
  return path;
}
export function configured(fallback: () => Backend): Backend {
  let raw: string;
  try {
    raw = textFile(configPath(), 16384);
  } catch (e) {
    if (process.env.OMAKASE_CONFIG === undefined && (e as NodeJS.ErrnoException).code === "ENOENT")
      return fallback();
    throw e;
  }
  const c = parse(raw);
  check(
    object(c) &&
      Object.keys(c).every(
        (k) =>
          ["provider", "endpoint", "model", "api_key_env", "prompt"].includes(k) && typeof c[k] === "string",
      ),
  );
  const { provider, endpoint, model, api_key_env: key, prompt = "default" } = c;
  check(
    typeof provider === "string" &&
      typeof model === "string" &&
      typeof key === "string" &&
      /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key),
  );
  check(prompt === "default" || prompt === "gpt" || prompt === "claude");
  return backend(provider, model, process.env[key] ?? "", endpoint as string | undefined, prompt);
}
