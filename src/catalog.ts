// Model catalog: expose only E2EE-capable (Confidential TEE) models.
import { BASE, MODEL_ALLOWLIST, MODELS_TTL, NEARAI_API_KEY } from "./config.js";
import { httpError, isRecord } from "./utils.js";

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

export interface Catalog {
    at: number;
    all: ModelEntry[];
    e2ee: Set<string>;
    refreshing: Promise<void> | null;
}
export const catalog: Catalog = { at: 0, all: [], e2ee: new Set(), refreshing: null };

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

export function getCatalog(): Promise<Catalog> {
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

export type { ModelEntry };