import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { object, parse } from "./types.js";
import { textFile, hash } from "./paths.js";
export type Preset = "default" | "gpt" | "claude";
const setupMessages = {
  config_path: "OMAKASE_CONFIG must be an absolute file path.",
  config_read: "Cannot read the reviewer config as a bounded UTF-8 file.",
  config_json: "Reviewer config must be one valid JSON object.",
  config_field: "Reviewer config contains an unknown field.",
  provider: "Select a supported provider.",
  endpoint: "Set a valid endpoint for the selected gateway. Omit it for direct Gemini.",
  model: "Set a valid reviewer model ID.",
  api_key_env: "Set api_key_env to an environment variable name.",
  api_key: "Set the required reviewer key environment variable to a valid token.",
  prompt: "Set prompt to default, gpt or claude.",
  prompt_assets: "Packaged reviewer prompt assets are missing or unreadable.",
} as const;
type SetupCode = keyof typeof setupMessages;
export class ConfigError extends Error {
  constructor(readonly setupCode: SetupCode) {
    super(setupMessages[setupCode]);
  }
}
function requireSetting(value: unknown, code: SetupCode): asserts value {
  if (!value) throw new ConfigError(code);
}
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
    try {
      // Package stores can install immutable assets as hard links. This is a fixed package path.
      const text = textFile(join(packageRoot, "prompts", `${name}.md`), 65536, { allowLinks: true });
      requireSetting(text.trim(), "prompt_assets");
      return text;
    } catch {
      throw new ConfigError("prompt_assets");
    }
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
  requireSetting(typeof key === "string" && key && /^[!-~]+$/.test(key), "api_key");
  requireSetting(/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/.test(model), "model");
  const direct = provider === "gemini";
  requireSetting(direct || provider === "genai" || provider === "openai", "provider");
  const root = direct ? "https://generativelanguage.googleapis.com" : base?.replace(/\/$/, "");
  requireSetting(root && (!direct || base === undefined), "endpoint");
  const m = /^(https?):\/\/([a-zA-Z0-9.-]+)(?::([0-9]{1,5}))?((?:\/[a-zA-Z0-9._~-]+)*)$/.exec(root);
  requireSetting(
    m?.[2].split(".").every((x) => x && x.length <= 63 && !x.startsWith("-") && !x.endsWith("-")) &&
      Number(m[3] ?? 443) > 0 &&
      Number(m[3] ?? 443) <= 65535 &&
      !m[4].split("/").some((x) => x === "." || x === "..") &&
      (m[1] === "https" || m[2] === "127.0.0.1"),
    "endpoint",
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
  requireSetting(isAbsolute(path) && !path.includes("\0"), "config_path");
  return path;
}
export function configured(fallback: () => Backend): Backend {
  const path = configPath();
  let raw: string;
  try {
    raw = textFile(path, 16384);
  } catch (e) {
    if (process.env.OMAKASE_CONFIG === undefined && (e as NodeJS.ErrnoException).code === "ENOENT")
      return fallback();
    throw new ConfigError("config_read");
  }
  let c: unknown;
  try {
    c = parse(raw);
  } catch {
    throw new ConfigError("config_json");
  }
  requireSetting(object(c), "config_json");
  requireSetting(
    Object.keys(c).every((k) => ["provider", "endpoint", "model", "api_key_env", "prompt"].includes(k)),
    "config_field",
  );
  const { provider, endpoint, model, api_key_env: key, prompt = "default" } = c;
  requireSetting(typeof provider === "string", "provider");
  requireSetting(endpoint === undefined || typeof endpoint === "string", "endpoint");
  requireSetting(typeof model === "string", "model");
  requireSetting(typeof key === "string" && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key), "api_key_env");
  requireSetting(prompt === "default" || prompt === "gpt" || prompt === "claude", "prompt");
  return backend(provider, model, process.env[key] ?? "", endpoint, prompt);
}
