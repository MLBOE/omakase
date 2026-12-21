import { homedir } from "node:os";
import { dirname, join, isAbsolute, resolve } from "node:path";
import { object, parse } from "./core/types.js";
import { paths, textFile } from "./core/paths.js";
import {
  backend,
  configured,
  harnesses,
  requireSetting,
  ConfigError,
  type Harness,
  type Backend,
  type PiReference,
} from "./core/config.js";
function configPaths(harness: Harness) {
  const explicit = process.env.OMAKASE_CONFIG;
  if (explicit !== undefined) {
    requireSetting(isAbsolute(explicit) && !explicit.includes("\0"), "config_path");
    return [explicit];
  }
  const dir = join(homedir(), ".config/omakase");
  return [join(dir, `${harness}.json`), join(dir, "config.json")];
}
/** Resolve the same operator-owned files for review and agy's path exclusions. */
function selectedConfig(harness: Harness) {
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
/** All candidate configs and selected local methods, with lexical and resolved paths.
 * Errors in the calling host prevent a shortcut. Never resolve credentials here. */
export function protectedConfigPaths(caller: Harness, cwd: string) {
  const configs = [...new Set(harnesses.flatMap(configPaths))].map((path) => paths(cwd, path));
  for (const harness of harnesses) {
    let file: string | undefined;
    try {
      file = selectedConfig(harness)?.promptFile;
    } catch (error) {
      // A broken file for another host must not send an ordinary action to a reviewer.
      if (harness === caller || !(error instanceof ConfigError)) throw error;
    }
    if (!file) continue;
    try {
      configs.push(paths(cwd, file));
    } catch (error) {
      // Keep all other exclusions when only the other host’s method is unresolvable.
      if (harness === caller) throw error;
    }
  }
  return configs;
}
/** Shared launcher compatibility only. A present config replaces every legacy setting. */
export function settings(): Backend;
export function settings(harness: Harness): Backend | PiReference;
export function settings(harness: Harness = "agy") {
  const selected = selectedConfig(harness);
  if (selected) return configured(harness, selected.c, selected.promptFile);
  return legacyBackend();
}
function legacyBackend() {
  const e = process.env,
    model = e.AGY_APPROVE_MODEL || "gemini-4-hydrogen";
  const gateway = e.AGY_LLM_GATEWAY_URL?.trim().replace(/\/+$/, "");
  if (!gateway) return backend("gemini", model, e.GEMINI_API_KEY ?? "", undefined, "default");
  const wire = (e.AGY_LLM_GATEWAY_WIRE_PROTOCOL || "genai").trim().toLowerCase();
  if (wire !== "genai" && wire !== "openai") throw new ConfigError("provider");
  const b = backend(
    wire,
    model,
    e.AGY_LLM_GATEWAY_API_KEY ?? "",
    gateway.replace(/\/v1beta$/, ""),
    "default",
    e.AGY_LLM_GATEWAY_CA_CERT || undefined,
  );
  for (const line of (e.AGY_LLM_GATEWAY_HEADERS || "").split(/[,\n]/)) {
    const i = line.indexOf(":"),
      name = line.slice(0, i).trim().toLowerCase();
    if (
      i > 0 &&
      name &&
      ![
        "authorization",
        "proxy-authorization",
        "host",
        "content-type",
        "content-length",
        "transfer-encoding",
      ].includes(name)
    )
      b.headers[name] = line.slice(i + 1).trim();
  }
  return b;
}
