import {
  backend,
  configured,
  ConfigError,
  type Harness,
  type Backend,
  type PiReference,
} from "./core/config.js";
/** Shared launcher compatibility only. A present config replaces every legacy setting. */
export function settings(): Backend;
export function settings(harness: Harness): Backend | PiReference;
export function settings(harness: Harness = "agy") {
  return configured(harness, () => {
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
  });
}
