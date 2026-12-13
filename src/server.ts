// NEAR AI E2EE verifying proxy (TypeScript).
// Local OpenAI-compatible endpoint -> attested, end-to-end encrypted inference (E2EE v4).
// Plaintext never leaves this process except inside the encrypted enclave envelope.
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import crypto from "node:crypto";
import {
    InferenceClient,
    getSdkError,
    isVerificationError,
    type InferenceClientOptions,
    type VerifiedCompletionResult,
    type VerifiedModelCompletionResult,
} from "@nearai/inference-sdk/node";
import type OpenAI from "openai"; // types only; the runtime copy ships with the SDK

type ChatCompletionChunk = OpenAI.Chat.Completions.ChatCompletionChunk;
// NonStreaming keeps `stream` optional, so `delete params.stream` stays legal.
// The streaming call re-adds `stream: true` and resolves to the streaming overload.
type ChatCreateParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;

// ---- Configuration ----
const NEARAI_API_KEY = process.env.NEARAI_API_KEY;
if (!NEARAI_API_KEY) {
    console.error("NEARAI_API_KEY is required");
    process.exit(1);
}

const BASE = (process.env.NEAR_BASE_URL ?? "https://cloud-api.near.ai/v1").replace(/\/+$/, "");
const PORT = Number(process.env.PORT ?? "8000");
const HOST = process.env.HOST ?? "0.0.0.0";
const PROXY_API_KEY = process.env.PROXY_API_KEY ?? "";
const STRICT_TCB = process.env.STRICT_TCB === "true";
const MODEL_ALLOWLIST = (process.env.MODEL_ALLOWLIST ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const MODELS_TTL = Number(process.env.MODELS_CACHE_TTL_MS ?? "600000") || 600000;
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES ?? "33554432");
const VERIFY_STREAM_MODE = process.env.VERIFY_STREAM_MODE ?? "receipt-after";
if (VERIFY_STREAM_MODE !== "receipt-after" && VERIFY_STREAM_MODE !== "receipt-before") {
    console.error("VERIFY_STREAM_MODE must be 'receipt-after' or 'receipt-before'");
    process.exit(1);
}
const PREFLIGHT_RETRY_BUDGET_MS = Number(process.env.PREFLIGHT_RETRY_BUDGET_MS ?? "60000");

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
const client = new InferenceClient(clientOptions);

// ---- Small helpers ----
type ErrorWithStatus = Error & { status: number };

function httpError(status: number, message: string): ErrorWithStatus {
    return Object.assign(new Error(message), { status });
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface ModelEntry {
    id: string;
    [key: string]: unknown;
}

function isModelEntry(value: unknown): value is ModelEntry {
    return isRecord(value) && typeof value.id === "string";
}

async function apiGet(path: string): Promise<unknown> {
    const res = await fetch(BASE + path, { headers: { Authorization: `Bearer ${NEARAI_API_KEY}` } });
    if (!res.ok) throw httpError(502, `GET ${path} -> HTTP ${res.status}`);
    return res.json();
}

async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
    const queue = [...items];
    await Promise.all(
        Array.from({ length: Math.min(limit, queue.length) }, async () => {
            for (; ;) {
                const item = queue.shift();
                if (item === undefined) return;
                await fn(item);
            }
        }),
    );
}

// Transient preflight failures (evidence/collateral fetches) are safe to retry:
// they happen BEFORE the prompt is encrypted and sent, so no inference is billed.
// Never retry cryptographic failures or ambiguous completion-transport errors.
function isRetryablePreflight(err: unknown): boolean {
    const sdk = getSdkError(err);
    if (!sdk || !sdk.retryable) return false;
    if (isVerificationError(sdk)) return true; // quote.collateral_unavailable, gpu.*_request_failed, ...
    const f = sdk.failure;
    if (f.code === "api.transport_failed" || f.code === "api.http_status") {
        return f.details.resource !== "completion"; // pre-inference API resources only
    }
    return false;
}

// Retry transient preflight failures until the time budget runs out.
// Safe: these failures happen BEFORE the prompt is encrypted and sent,
// so retries never run (or bill) inference twice.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function withPreflightRetry<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
    budgetMs = PREFLIGHT_RETRY_BUDGET_MS,
): Promise<T> {
    const deadline = Date.now() + budgetMs;
    let delay = 500;
    for (let attempt = 1; ; attempt++) {
        if (signal?.aborted) throw new DOMException("Client closed request", "AbortError");
        try {
            return await fn();
        } catch (err) {
            const now = Date.now();
            if (!isRetryablePreflight(err) || now >= deadline) throw err;
            // Exponential backoff with jitter, capped at 5 s; never sleep past the deadline.
            const wait = Math.min(Math.round(delay * (0.8 + Math.random() * 0.4)), deadline - now);
            console.warn(
                `[preflight] attempt ${attempt} failed (${getSdkError(err)?.failure.code}); ` +
                `retrying in ${wait} ms, ${Math.round((deadline - now) / 1000)} s left`,
            );
            await sleep(wait);
            delay = Math.min(delay * 2, 5000);
        }
    }
}

// ---- Model catalog: expose only E2EE-capable (Confidential TEE) models ----
interface Catalog {
    at: number;
    all: ModelEntry[];
    e2ee: Set<string>;
    refreshing: Promise<void> | null;
}
const catalog: Catalog = { at: 0, all: [], e2ee: new Set(), refreshing: null };

async function refreshCatalog(): Promise<void> {
    const list = await apiGet("/models");
    const all = isRecord(list) && Array.isArray(list.data) ? list.data.filter(isModelEntry) : [];
    const e2ee = new Set<string>();
    await mapLimit(all, 8, async (m) => {
        if (MODEL_ALLOWLIST.length > 0 && !MODEL_ALLOWLIST.includes(m.id)) return;
        try {
            const meta = await apiGet(`/model/${encodeURIComponent(m.id)}`);
            const metadata = isRecord(meta) ? meta.metadata : undefined;
            // Same capability check the SDK itself performs before enabling E2EE.
            if (isRecord(metadata) && metadata.providerType === "vllm" && metadata.attestationSupported === true) {
                e2ee.add(m.id);
            }
        } catch {
            /* metadata unavailable -> treat as not E2EE-capable */
        }
    });
    catalog.at = Date.now();
    catalog.all = all.filter((m) => e2ee.has(m.id));
    catalog.e2ee = e2ee;
    console.log(`[catalog] ${catalog.all.length}/${all.length} models are Confidential TEE (E2EE-capable)`);
}

function getCatalog(): Promise<Catalog> {
    const stale = Date.now() - catalog.at >= MODELS_TTL;
    if (!catalog.refreshing && (catalog.at === 0 || stale)) {
        catalog.refreshing = refreshCatalog().finally(() => {
            catalog.refreshing = null;
        });
        catalog.refreshing.catch(() => { }); // background refresh failures are non-fatal
    }
    if (catalog.at === 0 && catalog.refreshing) return catalog.refreshing.then(() => catalog);
    return Promise.resolve(catalog); // stale-while-revalidate
}

// ---- Local auth (the client's key never leaves this machine) ----
function authorized(req: IncomingMessage): boolean {
    if (!PROXY_API_KEY) return true;
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
    const raw = match?.[1] ?? req.headers["x-api-key"] ?? "";
    const token = Array.isArray(raw) ? (raw[0] ?? "") : raw;
    const a = crypto.createHash("sha256").update(token).digest();
    const b = crypto.createHash("sha256").update(PROXY_API_KEY).digest();
    return crypto.timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, obj: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(obj));
}

function readBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on("data", (c: Buffer) => {
            size += c.length;
            if (size > MAX_BODY_BYTES) {
                reject(httpError(413, "Request body too large"));
                req.destroy();
                return;
            }
            chunks.push(c);
        });
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", reject);
    });
}

// ---- Error mapping ----
interface HttpError {
    status: number;
    type: string;
    code?: string;
    message: string;
}

function toHttpError(err: unknown): HttpError {
    const sdk = getSdkError(err); // unwraps SDK errors from the OpenAI client's cause chain
    if (sdk) {
        return {
            status: 502,
            type: isVerificationError(sdk) ? "verification_error" : "near_api_error",
            code: sdk.failure.code,
            message: sdk.message,
        };
    }
    if (err instanceof Error) {
        if (err.name === "AbortError" || err.name === "APIUserAbortError") {
            return { status: 499, type: "client_closed", message: "Client closed request" };
        }
        const status = (err as Partial<ErrorWithStatus>).status;
        const code = (err as { code?: unknown }).code;
        if (code === "ABORT_ERR") return { status: 499, type: "client_closed", message: "Client closed request" };
        if (typeof status === "number") {
            return { status, type: "upstream_error", code: typeof code === "string" ? code : undefined, message: err.message };
        }
        return { status: 502, type: "proxy_error", message: err.message };
    }
    return { status: 502, type: "proxy_error", message: "Unknown error" };
}

// ---- Receipt verification ----
// Receipt lookup can fail transiently; retry. Cryptographic failures are final.
async function verifyReceipt(id: string): Promise<VerifiedCompletionResult> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            return await client.verifyResponse(id);
        } catch (err) {
            lastErr = err;
            const sdk = getSdkError(err);
            if (sdk && isVerificationError(sdk)) throw err;
            if (attempt < 3) await new Promise((r) => setTimeout(r, 400 * attempt));
        }
    }
    throw lastErr;
}

function requireProviderTee(receipt: VerifiedCompletionResult): asserts receipt is VerifiedModelCompletionResult {
    if (receipt.signatureKind !== "provider_tee") {
        throw httpError(502, `Expected a model-signed (provider_tee) receipt, got '${receipt.signatureKind}'`);
    }
}

// ---- Chat completions ----
async function handleChat(
    req: IncomingMessage,
    res: ServerResponse,
    body: Record<string, unknown> & { model: string },
): Promise<void> {
    const cat = await getCatalog();
    if (!cat.e2ee.has(body.model)) {
        sendJson(res, 400, {
            error: {
                message: `Model '${body.model}' is not a Confidential TEE model. This proxy only serves E2EE-capable models; see GET /v1/models.`,
                type: "invalid_request_error",
                code: "model_not_e2ee",
            },
        });
        return;
    }

    const ac = new AbortController();
    res.on("close", () => {
        if (!res.writableEnded) ac.abort();
    });

    // The proxy forwards the client's OpenAI-compatible body as-is; the enclave
    // validates it. Only `model` is gated locally (E2EE allowlist check above).
    const params = { ...body } as unknown as ChatCreateParams;
    const wantsStream = body.stream === true;
    delete params.stream;
    if (!wantsStream) delete params.stream_options;

    const started = Date.now();

    if (!wantsStream) {
        const completion = await withPreflightRetry(
            async () => client.chat.completions.create({ ...params, stream: false }, { signal: ac.signal }),
            ac.signal,
        );
        const receipt = await verifyReceipt(completion.id);
        requireProviderTee(receipt); // verify BEFORE returning anything
        console.log(`[chat] model=${body.model} id=${completion.id} verified=provider_tee ms=${Date.now() - started}`);
        sendJson(res, 200, completion, { "X-NEAR-Verified": "provider_tee" });
        return;
    }

    // Streaming: every chunk is AEAD-decrypted with a key derived from the ECDH
    // secret shared with the attested enclave, so forged chunks fail immediately.
    const stream = await withPreflightRetry(
        async () => client.chat.completions.create({ ...params, stream: true }, { signal: ac.signal }),
        ac.signal,
    );
    res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
    });
    let id: string | undefined;
    const buffered: ChatCompletionChunk[] = [];
    for await (const chunk of stream) {
        id ??= chunk.id;
        if (VERIFY_STREAM_MODE === "receipt-before") buffered.push(chunk);
        else res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    if (!id) throw httpError(502, "Upstream stream produced no chunks");
    const receipt = await verifyReceipt(id); // signed receipt over exact wire bytes
    requireProviderTee(receipt);
    if (VERIFY_STREAM_MODE === "receipt-before") {
        for (const chunk of buffered) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.write(": near-verified provider_tee\n\n"); // SSE comment, ignored by clients
    res.write("data: [DONE]\n\n");
    res.end();
    console.log(`[chat] model=${body.model} id=${id} stream verified=provider_tee ms=${Date.now() - started}`);
}

function failChat(res: ServerResponse, err: unknown): void {
    const e = toHttpError(err);
    if (e.type !== "client_closed") {
        console.error(`[chat] FAILED type=${e.type} code=${e.code ?? "-"} msg=${e.message}`);
    }
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) {
        // Mid-stream failure: surface an OpenAI-style error event, then terminate.
        res.write(`data: ${JSON.stringify({ error: { message: e.message, type: e.type, code: e.code } })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
    } else {
        sendJson(res, e.status, { error: { message: e.message, type: e.type, code: e.code } });
    }
}

// ---- Router ----
async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://local").pathname;
    if (path === "/healthz") {
        sendJson(res, 200, { ok: true, e2ee: true, models: catalog.all.length });
        return;
    }
    if (!authorized(req)) {
        sendJson(res, 401, { error: { message: "Invalid proxy API key", type: "invalid_request_error" } });
        return;
    }

    if (req.method === "GET" && path === "/v1/models") {
        const cat = await getCatalog();
        sendJson(res, 200, { object: "list", data: cat.all });
        return;
    }
    if (req.method === "GET" && path.startsWith("/v1/models/")) {
        const id = decodeURIComponent(path.slice("/v1/models/".length));
        const cat = await getCatalog();
        const model = cat.all.find((m) => m.id === id);
        if (!model) {
            sendJson(res, 404, { error: { message: `Model '${id}' not found among E2EE-capable models`, type: "invalid_request_error" } });
            return;
        }
        sendJson(res, 200, model);
        return;
    }
    if (req.method === "POST" && path === "/v1/chat/completions") {
        let body: unknown;
        try {
            body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
        } catch (e) {
            const status = e instanceof Error && typeof (e as Partial<ErrorWithStatus>).status === "number"
                ? (e as ErrorWithStatus).status
                : 400;
            sendJson(res, status, {
                error: { message: status === 413 ? "Request body too large" : "Invalid JSON body", type: "invalid_request_error" },
            });
            return;
        }
        if (!isRecord(body) || typeof body.model !== "string") {
            sendJson(res, 400, { error: { message: "Body must be a JSON object with a string 'model'", type: "invalid_request_error" } });
            return;
        }
        try {
            await handleChat(req, res, body as Record<string, unknown> & { model: string });
        } catch (err) {
            failChat(res, err);
        }
        return;
    }
    if (req.method === "POST" && path === "/v1/completions") {
        sendJson(res, 400, {
            error: {
                message: "Legacy /v1/completions is not supported by the gateway in E2EE mode; use /v1/chat/completions",
                type: "invalid_request_error",
            },
        });
        return;
    }
    sendJson(res, 404, { error: { message: `Unknown route ${req.method ?? "?"} ${path}`, type: "invalid_request_error" } });
}

// ---- Bootstrap ----
const server = http.createServer((req, res) => {
    route(req, res).catch((err: unknown) => failChat(res, err));
});
server.keepAliveTimeout = 65000;
server.listen(PORT, HOST, () => {
    console.log(`NEAR AI E2EE proxy on http://${HOST}:${PORT} (E2EE v4, upstream ${BASE})`);
    if (!PROXY_API_KEY) console.warn("PROXY_API_KEY is empty: no local auth. Keep the port bound to 127.0.0.1!");
    // Warm the catalog and pre-verify one model so the first real chat is fast.
    getCatalog()
        .then(async (cat) => {
            const warm = cat.all[0]?.id;
            if (!warm) return;
            try {
                await withPreflightRetry(() => client.verify(warm));
                console.log(`[warmup] attestation verified for ${warm}`);
            } catch (e) {
                console.error(`[warmup] failed: ${e instanceof Error ? e.message : String(e)}`);
            }
        })
        .catch(() => { });
});
