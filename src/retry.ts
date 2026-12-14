// Transient preflight retry policy.
// Transient preflight failures (evidence/collateral fetches) are safe to retry:
// they happen BEFORE the prompt is encrypted and sent, so no inference is billed.
// Never retry cryptographic failures or ambiguous completion-transport errors.
import { getSdkError, isVerificationError } from "@nearai/inference-sdk/node";
import { PREFLIGHT_RETRY_BUDGET_MS } from "./config.js";

export function isRetryablePreflight(err: unknown): boolean {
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

export async function withPreflightRetry<T>(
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