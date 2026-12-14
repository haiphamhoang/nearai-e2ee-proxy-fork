// NEAR AI E2EE verifying proxy (TypeScript).
// Local OpenAI-compatible endpoint -> attested, end-to-end encrypted inference (E2EE v4).
// Plaintext never leaves this process except inside the encrypted enclave envelope.
import http from "node:http";
import { BASE, HOST, PORT, PROXY_API_KEY, client } from "./config.js";
import { getCatalog } from "./catalog.js";
import { withPreflightRetry } from "./retry.js";
import { route } from "./router.js";
import { failChat } from "./chat.js";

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