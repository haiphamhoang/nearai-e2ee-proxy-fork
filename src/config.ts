// Environment-driven configuration and the NEAR AI inference client.
import {
    InferenceClient,
    type InferenceClientOptions,
} from "@nearai/inference-sdk/node";

export const NEARAI_API_KEY = process.env.NEARAI_API_KEY;
if (!NEARAI_API_KEY) {
    console.error("NEARAI_API_KEY is required");
    process.exit(1);
}

export const BASE = (process.env.NEAR_BASE_URL ?? "https://cloud-api.near.ai/v1").replace(/\/+$/, "");
export const PORT = Number(process.env.PORT ?? "8000");
export const HOST = process.env.HOST ?? "0.0.0.0";
export const PROXY_API_KEY = process.env.PROXY_API_KEY ?? "";
const STRICT_TCB = process.env.STRICT_TCB === "true";
export const MODEL_ALLOWLIST = (process.env.MODEL_ALLOWLIST ?? "").split(",").map((s) => s.trim()).filter(Boolean);
export const MODELS_TTL = Number(process.env.MODELS_CACHE_TTL_MS ?? "600000") || 600000;
export const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES ?? "33554432");
export const VERIFY_STREAM_MODE = process.env.VERIFY_STREAM_MODE ?? "receipt-after";
if (VERIFY_STREAM_MODE !== "receipt-after" && VERIFY_STREAM_MODE !== "receipt-before") {
    console.error("VERIFY_STREAM_MODE must be 'receipt-after' or 'receipt-before'");
    process.exit(1);
}
export const PREFLIGHT_RETRY_BUDGET_MS = Number(process.env.PREFLIGHT_RETRY_BUDGET_MS ?? "60000");

// The SDK verifies Gateway + model attestation (Intel TDX + NVIDIA GPU evidence),
// pins Gateway TLS to the attested key, encrypts the whole request body to the
// attested model key (E2EE v4 default since 0.4.0) and decrypts replies locally.
const tcbStatuses = STRICT_TCB ? (["UpToDate"] as const) : undefined;
const clientOptions: InferenceClientOptions = {
    baseUrl: BASE,
    apiKey: NEARAI_API_KEY,
    e2ee: true,
    gatewayVerification: tcbStatuses ? { policy: { acceptedTcbStatuses: tcbStatuses } } : undefined,
    modelVerification: tcbStatuses ? { policy: { acceptedTcbStatuses: tcbStatuses } } : undefined,
};
export const client = new InferenceClient(clientOptions);