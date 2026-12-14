// Retry policy for the preflight phase (attestation/evidence fetches).
//
// These failures happen BEFORE the prompt is encrypted and sent, so retrying
// them can never run or bill inference twice. Cryptographic failures and
// ambiguous completion-transport errors are final and never retried.
import { getSdkError, isVerificationError } from "@nearai/inference-sdk/node";
import { preflightRetryBudgetMs } from "./config.js";
import { sleep } from "./utils.js";

const INITIAL_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 5_000;
const JITTER = 0.2; // +/- 20%

export function isRetryablePreflight(err: unknown): boolean {
    const sdk = getSdkError(err);
    if (!sdk || !sdk.retryable) return false;

    // Verification errors (quote.collateral_unavailable, gpu.*_request_failed, ...)
    // are always safe to retry.
    if (isVerificationError(sdk)) return true;

    // Among API errors, only pre-inference resources are retryable; a failure
    // on the completion itself may already have been billed.
    const failure = sdk.failure;
    if (failure.code === "api.transport_failed" || failure.code === "api.http_status") {
        return failure.details.resource !== "completion";
    }
    return false;
}

/** Run fn, retrying transient preflight failures until the budget runs out. */
export async function withPreflightRetry<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
    budgetMs = preflightRetryBudgetMs,
): Promise<T> {
    const deadline = Date.now() + budgetMs;
    let backoff = INITIAL_BACKOFF_MS;

    for (let attempt = 1; ; attempt++) {
        if (signal?.aborted) throw new DOMException("Client closed request", "AbortError");

        try {
            return await fn();
        } catch (err) {
            const now = Date.now();
            if (!isRetryablePreflight(err) || now >= deadline) throw err;

            // Never sleep past the deadline.
            const wait = Math.min(roundWithJitter(backoff), deadline - now);
            console.warn(
                `[preflight] attempt ${attempt} failed (${getSdkError(err)?.failure.code}); ` +
                `retrying in ${wait} ms, ${Math.round((deadline - now) / 1000)} s left`,
            );
            await sleep(wait);
            backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        }
    }
}

function roundWithJitter(ms: number): number {
    return Math.round(ms * (1 - JITTER + Math.random() * JITTER * 2));
}