import { backend, configured } from "./core/config.js";
import { check } from "./core/types.js";
/** Shared launcher compatibility only. A present config replaces every legacy setting. */
export function settings() {
  return configured(() => {
    const e = process.env,
      model = e.AGY_APPROVE_MODEL || "gemini-4-hydrogen";
    const gateway = e.AGY_LLM_GATEWAY_URL?.trim().replace(/\/+$/, "");
    if (!gateway) return backend("gemini", model, e.GEMINI_API_KEY ?? "", undefined, "default");
    const wire = (e.AGY_LLM_GATEWAY_WIRE_PROTOCOL || "genai").trim().toLowerCase();
    check(wire === "genai" || wire === "openai");
    const b = backend(
      wire,
      model,
      e.AGY_LLM_GATEWAY_API_KEY ?? "",
      gateway.replace(/\/v1beta$/, ""),
      "default",
    );
    b.ca = e.AGY_LLM_GATEWAY_CA_CERT || undefined;
    for (const line of (e.AGY_LLM_GATEWAY_HEADERS || "").split(/[,\n]/)) {
      const i = line.indexOf(":"),
        name = line.slice(0, i).trim().toLowerCase();
      if (
        i > 0 &&
        name &&
        !["authorization", "host", "content-type", "content-length", "transfer-encoding"].includes(name)
      )
        b.headers[name] = line.slice(i + 1).trim();
    }
    return b;
  });
}
