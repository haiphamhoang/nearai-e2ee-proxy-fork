// Request router.
import type { IncomingMessage, ServerResponse } from "node:http";
import { catalog, getCatalog } from "./catalog.js";
import { authorized, readBody, sendJson } from "./http.js";
import { isRecord, type ErrorWithStatus } from "./utils.js";
import { failChat, handleChat } from "./chat.js";

export async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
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