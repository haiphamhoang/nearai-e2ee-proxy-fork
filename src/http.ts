// Local auth and HTTP response/body helpers.
import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { MAX_BODY_BYTES, PROXY_API_KEY } from "./config.js";
import { httpError } from "./utils.js";

// ---- Local auth (the client's key never leaves this machine) ----
export function authorized(req: IncomingMessage): boolean {
    if (!PROXY_API_KEY) return true;
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "");
    const raw = match?.[1] ?? req.headers["x-api-key"] ?? "";
    const token = Array.isArray(raw) ? (raw[0] ?? "") : raw;
    const a = crypto.createHash("sha256").update(token).digest();
    const b = crypto.createHash("sha256").update(PROXY_API_KEY).digest();
    return crypto.timingSafeEqual(a, b);
}

export function sendJson(res: ServerResponse, status: number, obj: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(obj));
}

export function readBody(req: IncomingMessage): Promise<Buffer> {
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