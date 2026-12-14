// Local auth and HTTP response/body helpers.
import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { maxBodyBytes, proxyApiKey } from "./config.js";
import { httpError } from "./utils.js";

/**
 * Constant-time check of the client's key against PROXY_API_KEY.
 * With no PROXY_API_KEY configured, every request is allowed.
 */
export function isAuthorized(req: IncomingMessage): boolean {
    if (!proxyApiKey) return true;

    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1];
    const headerKey = req.headers["x-api-key"];
    const presented = bearer ?? (Array.isArray(headerKey) ? headerKey[0] : headerKey) ?? "";

    const presentedHash = crypto.createHash("sha256").update(presented).digest();
    const expectedHash = crypto.createHash("sha256").update(proxyApiKey).digest();
    return crypto.timingSafeEqual(presentedHash, expectedHash);
}

export function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
    res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
    res.end(JSON.stringify(body));
}

/** Collect the request body, rejecting anything larger than maxBodyBytes. */
export function readBody(req: IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let received = 0;

        req.on("data", (chunk: Buffer) => {
            received += chunk.length;
            if (received > maxBodyBytes) {
                reject(httpError(413, "Request body too large"));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", reject);
    });
}