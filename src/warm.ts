// Warm-model registry and periodic attestation refresh.
//
// The SDK caches per-model attestation sessions for one hour (default TTL).
// After a session expires, the next request to that model pays a full preflight
// (gateway + model attestation). To keep first requests fast we:
//   - warm WARM_MODELS (plus the last recently used models) at startup;
//   - re-verify them every WARM_INTERVAL_MS in the background.
import { client, warmModels, warmIntervalMs } from "./config.js";
import { catalogState } from "./catalog.js";
import { withPreflightRetry } from "./retry.js";

const RECENT_MODELS_LIMIT = 3;

// Most recently used models, newest first, capped at RECENT_MODELS_LIMIT.
const recentModels: string[] = [];

/** Record a model that was just served, for the warm registry. */
export function noteModelUse(model: string): void {
    const index = recentModels.indexOf(model);
    if (index !== -1) recentModels.splice(index, 1);
    recentModels.unshift(model);
    if (recentModels.length > RECENT_MODELS_LIMIT) recentModels.length = RECENT_MODELS_LIMIT;
}

/**
 * Models to keep warm: the explicit WARM_MODELS list first, then recently
 * used models. Models missing from the catalog are skipped with a warning.
 */
export function warmModelList(): string[] {
    const candidates = [...warmModels, ...recentModels];
    const seen = new Set<string>();
    const result: string[] = [];

    for (const model of candidates) {
        if (seen.has(model)) continue;
        seen.add(model);
        if (!catalogState.e2eeCapable.has(model)) {
            console.warn(`[warm] model '${model}' is not in the catalog, skipping`);
            continue;
        }
        result.push(model);
    }
    return result;
}

/** Verify one model's attestation, forcing a fresh session into the SDK cache. */
async function warmOne(model: string): Promise<void> {
    try {
        await withPreflightRetry(() => client.verify(model, { forceRefresh: true }));
        console.log(`[warm] attestation refreshed for ${model}`);
    } catch (err) {
        console.warn(`[warm] failed for ${model}: ${err instanceof Error ? err.message : String(err)}`);
    }
}

/** Warm every model in the list, sequentially (preflight is heavy). */
export async function warmAll(): Promise<void> {
    for (const model of warmModelList()) {
        await warmOne(model);
    }
}

/**
 * Startup warmup: warm WARM_MODELS when at least one of them exists;
 * otherwise fall back to the first catalog model (old behaviour).
 */
export async function warmOnStartup(): Promise<void> {
    const list = warmModelList();
    if (list.length > 0) {
        await warmAll();
        return;
    }
    const fallback = catalogState.models[0]?.id;
    if (fallback) await warmOne(fallback);
}

/** Keep warm models fresh: re-verify them every warmIntervalMs. */
export function startWarmTimer(): void {
    setInterval(() => {
        void warmAll();
    }, warmIntervalMs).unref();
}