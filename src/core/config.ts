import { homedir } from "node:os";
import { dirname, join, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { X509Certificate } from "node:crypto";
import { object, parse } from "./types.js";
import { assetText, textFile, hash } from "./paths.js";
/** A bundled method or an absolute local method path. Never serialize the latter. */
export type Preset = "default" | "gpt" | "claude" | { file: string };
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
  pi_provider: "Use pi_provider only in Pi with openai-responses and no endpoint or api_key_env.",
  pi_model: "Select a Pi provider and model with an OpenAI Responses API base ending in /v1.",
  pi_auth: "Pi could not supply a usable reviewer API key. Check the selected provider in Pi.",
  ca_cert: "Set the CA certificate path to a readable PEM certificate or bundle.",
  prompt: "Set prompt to default, gpt or claude.",
  prompt_file: "Use prompt_file alone with a readable, nonempty UTF-8 file up to 64 KiB.",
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
  wire: "genai" | "openai" | "openai-responses";
  url: string;
  headers: Record<string, string>;
  model: string;
  preset: Preset;
  /** Optional operator-supplied PEM trust roots, loaded during configuration. */
  ca?: string;
}
export const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
export function prompts(preset: Preset) {
  const asset = (name: string) => {
    try {
      const text = assetText(join(packageRoot, "prompts", `${name}.md`), 65536);
      requireSetting(text.trim(), "prompt_assets");
      return text;
    } catch {
      throw new ConfigError("prompt_assets");
    }
  };
  const policy = asset("policy");
  let method = "";
  if (typeof preset === "object") {
    try {
      const text = textFile(preset.file, 65536);
      requireSetting(text.trim(), "prompt_file");
      method = `${text}\n`;
    } catch {
      throw new ConfigError("prompt_file");
    }
  } else if (preset === "gpt" || preset === "claude") method = asset(preset);
  else requireSetting(preset === "default", "prompt");
  const system = `${method + policy + asset("inspection")}\n${asset("environment")}`;
  return {
    system,
    policyDigest: hash(policy),
    promptDigest: hash(system),
    mixed: asset("mixed"),
    nudge: asset("nudge"),
    final: asset("final"),
  };
}
function requireModel(model: unknown): asserts model is string {
  requireSetting(typeof model === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,199}$/.test(model), "model");
}
export function validKey(key: unknown): key is string {
  return typeof key === "string" && /^[!-~]+$/.test(key);
}
export function backend(
  provider: string,
  model: string,
  key: string,
  base: string | undefined,
  preset: Preset,
  caPath?: string,
): Backend {
  requireSetting(validKey(key), "api_key");
  requireModel(model);
  const direct = provider === "gemini";
  requireSetting(
    direct || provider === "genai" || provider === "openai" || provider === "openai-responses",
    "provider",
  );
  const root = direct ? "https://generativelanguage.googleapis.com" : base?.replace(/\/$/, "");
  requireSetting(root && (!direct || base === undefined), "endpoint");
  const m =
    /^(https?):\/\/([a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+\])(?::([0-9]{1,5}))?((?:\/[a-zA-Z0-9._~-]+)*)$/.exec(
      root,
    );
  requireSetting(
    m &&
      (m[2].startsWith("[") ||
        m[2].split(".").every((x) => x && x.length <= 63 && !x.startsWith("-") && !x.endsWith("-"))) &&
      Number(m[3] ?? 443) > 0 &&
      Number(m[3] ?? 443) <= 65535 &&
      !m[4].split("/").some((x) => x === "." || x === "..") &&
      URL.canParse(root),
    "endpoint",
  );
  const wire = direct ? "genai" : provider;
  return {
    wire,
    model,
    preset,
    ca: caPath === undefined ? undefined : readCA(caPath),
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
function readCA(path: string) {
  try {
    const text = assetText(path, 4 * 1024 * 1024);
    const certificates = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
    requireSetting(certificates?.length, "ca_cert");
    for (const pem of certificates) new X509Certificate(pem);
    return text;
  } catch {
    throw new ConfigError("ca_cert");
  }
}
export const harnesses = ["agy", "pi"] as const;
export type Harness = (typeof harnesses)[number];
/** A validated reference. Only Pi can supply the destination and credentials at tool time. */
export interface PiReference {
  wire: "openai-responses";
  piProvider: string;
  model: string;
  preset: Preset;
  ca?: string;
}
export function configPaths(harness: Harness) {
  const explicit = process.env.OMAKASE_CONFIG;
  if (explicit !== undefined) {
    requireSetting(isAbsolute(explicit) && !explicit.includes("\0"), "config_path");
    return [explicit];
  }
  const dir = join(homedir(), ".config/omakase");
  return [join(dir, `${harness}.json`), join(dir, "config.json")];
}
/** Resolve the same operator-owned files for review and agy's path exclusions. */
export function selectedConfig(harness: Harness) {
  let selected: string | undefined;
  let raw: string | undefined;
  for (const path of configPaths(harness)) {
    try {
      raw = textFile(path, 16384);
      selected = path;
      break;
    } catch (e) {
      if (process.env.OMAKASE_CONFIG !== undefined || (e as NodeJS.ErrnoException).code !== "ENOENT")
        throw new ConfigError("config_read");
    }
  }
  if (raw === undefined || !selected) return;
  let c: unknown;
  try {
    c = parse(raw);
  } catch {
    throw new ConfigError("config_json");
  }
  requireSetting(object(c), "config_json");
  const file = c.prompt_file;
  if (file === undefined) return { c };
  requireSetting(
    c.prompt === undefined && typeof file === "string" && file.trim() && !file.includes("\0"),
    "prompt_file",
  );
  if (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(file))
    requireSetting(!isAbsolute(file) && !file.includes(":"), "prompt_file");
  return { c, promptFile: resolve(dirname(selected), file) };
}
export function configured(harness: Harness, fallback: () => Backend): Backend | PiReference {
  const selected = selectedConfig(harness);
  if (!selected) return fallback();
  const { c, promptFile } = selected;
  requireSetting(
    Object.keys(c).every((k) =>
      [
        "provider",
        "endpoint",
        "model",
        "api_key_env",
        "pi_provider",
        "prompt",
        "prompt_file",
        "ca_cert",
      ].includes(k),
    ),
    "config_field",
  );
  const { provider, endpoint, model, api_key_env: key, prompt = "default", ca_cert: ca } = c;
  requireSetting(typeof provider === "string", "provider");
  requireSetting(endpoint === undefined || typeof endpoint === "string", "endpoint");
  requireModel(model);
  requireSetting(prompt === "default" || prompt === "gpt" || prompt === "claude", "prompt");
  const preset = promptFile ? { file: promptFile } : prompt;
  requireSetting(ca === undefined || (typeof ca === "string" && isAbsolute(ca)), "ca_cert");
  if (c.pi_provider !== undefined) {
    const piProvider = c.pi_provider;
    requireSetting(
      harness === "pi" &&
        provider === "openai-responses" &&
        key === undefined &&
        endpoint === undefined &&
        typeof piProvider === "string" &&
        piProvider.trim() &&
        piProvider.trim() === piProvider,
      "pi_provider",
    );
    return {
      wire: provider,
      piProvider,
      model,
      preset,
      ca: ca === undefined ? undefined : readCA(ca),
    };
  }
  requireSetting(typeof key === "string" && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(key), "api_key_env");
  return backend(provider, model, process.env[key] ?? "", endpoint, preset, ca);
}
