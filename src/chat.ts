// Chat completions handler (streaming and non-streaming).
import type { IncomingMessage, ServerResponse } from "node:http";
import type OpenAI from "openai"; // types only; the runtime copy ships with the SDK
import { client, VERIFY_STREAM_MODE } from "./config.js";
import { getCatalog } from "./catalog.js";
import { requireProviderTee, verifyReceipt } from "./verify.js";
import { withPreflightRetry } from "./retry.js";
import { sendJson } from "./http.js";
import { httpError, isRecord } from "./utils.js";
import { toHttpError } from "./errors.js";

type ChatCompletionChunk = OpenAI.Chat.Completions.ChatCompletionChunk;
// NonStreaming keeps `stream` optional, so `delete params.stream` stays legal.
// The streaming call re-adds `stream: true` and resolves to the streaming overload.
type ChatCreateParams = OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming;

export async function handleChat(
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

export function failChat(res: ServerResponse, err: unknown): void {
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