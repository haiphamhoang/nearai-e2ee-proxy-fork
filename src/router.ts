// Request router: maps URL paths to handlers.
import type { IncomingMessage, ServerResponse } from "node:http";
import { catalogState, getCatalog } from "./catalog.js";
import { isAuthorized, readBody, sendJson } from "./http.js";
import { isRecord, type StatusedError } from "./utils.js";
import { failChat, handleChat, type ChatRequestBody } from "./chat.js";

export async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://local").pathname;

    // Health probe answers before auth (and without waiting for a catalog
    // refresh) so container healthchecks never block or 401.
    if (path === "/healthz") {
        sendJson(res, 200, { ok: true, e2ee: true, models: catalogState.models.length });
        return;
    }

    if (!isAuthorized(req)) {
        sendJson(res, 401, { error: { message: "Invalid proxy API key", type: "invalid_request_error" } });
        return;
    }

    if (req.method === "GET" && path === "/v1/models") {
        const catalog = await getCatalog();
        sendJson(res, 200, { object: "list", data: catalog.models });
        return;
    }

    if (req.method === "GET" && path.startsWith("/v1/models/")) {
        const id = decodeURIComponent(path.slice("/v1/models/".length));
        const catalog = await getCatalog();
        const model = catalog.models.find((m) => m.id === id);
        if (!model) {
            sendJson(res, 404, { error: { message: `Model '${id}' not found among E2EE-capable models`, type: "invalid_request_error" } });
            return;
        }
        sendJson(res, 200, model);
        return;
    }

    if (req.method === "POST" && path === "/v1/chat/completions") {
        await handleChatCompletions(req, res);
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

/** Parse and validate the chat body, then delegate to handleChat. */
async function handleChatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: unknown;
    try {
        body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
    } catch (err) {
        const status = err instanceof Error && typeof (err as Partial<StatusedError>).status === "number"
            ? (err as StatusedError).status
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
        await handleChat(res, body as ChatRequestBody);
    } catch (err) {
        failChat(res, err);
    }
}