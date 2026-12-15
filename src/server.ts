// NEAR AI E2EE verifying proxy (TypeScript).
//
// Local OpenAI-compatible endpoint -> attested, end-to-end encrypted inference
// (E2EE v4). Plaintext never leaves this process except inside the encrypted
// enclave envelope.
import http from "node:http";
import { baseUrl, client, host, port, proxyApiKey } from "./config.js";
import { getCatalog } from "./catalog.js";
import { withPreflightRetry } from "./retry.js";
import { route } from "./router.js";
import { failChat } from "./chat.js";

const server = http.createServer((req, res) => {
    route(req, res).catch((err: unknown) => failChat(res, err));
});
// Slightly above one minute so keep-alive connections survive idle gaps.
server.keepAliveTimeout = 65_000;

server.listen(port, host, () => {
    console.log(`NEAR AI E2EE proxy on http://${host}:${port} (E2EE v4, upstream ${baseUrl})`);
    if (!proxyApiKey) {
        console.warn("PROXY_API_KEY is empty: no local auth. Keep the port bound to 127.0.0.1!");
    }

    // Warm the catalog and pre-verify one model so the first real chat is fast.
    getCatalog()
        .then(async (catalog) => {
            console.log(`[catalog] supported models: ${catalog.models.map((m) => m.id).join(", ") || "(none)"}`);
            const modelToWarm = catalog.models[0]?.id;
            if (!modelToWarm) return;
            try {
                await withPreflightRetry(() => client.verify(modelToWarm));
                console.log(`[warmup] attestation verified for ${modelToWarm}`);
            } catch (err) {
                console.error(`[warmup] failed: ${err instanceof Error ? err.message : String(err)}`);
            }
        })
        .catch(() => { });
});