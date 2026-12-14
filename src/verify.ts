// Response-receipt verification.
//
// A receipt is the provider's signature over the exact request/response bytes.
// Lookup can fail transiently, so it is retried; cryptographic failures are
// final. We additionally require the receipt to be signed by the model itself
// (provider_tee), not just by the Gateway.
import { getSdkError, isVerificationError, type VerifiedCompletionResult, type VerifiedModelCompletionResult } from "@nearai/inference-sdk/node";
import { client } from "./config.js";
import { httpError, sleep } from "./utils.js";

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 400;

export async function verifyReceipt(id: string): Promise<VerifiedCompletionResult> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
            return await client.verifyResponse(id);
        } catch (err) {
            lastError = err;
            // Cryptographic/verification failures will not change on retry.
            const sdk = getSdkError(err);
            if (sdk && isVerificationError(sdk)) throw err;
            if (attempt < MAX_ATTEMPTS) await sleep(RETRY_DELAY_MS * attempt);
        }
    }
    throw lastError;
}

/** Assert the receipt came from the attested model, not just the Gateway. */
export function requireProviderTee(receipt: VerifiedCompletionResult): asserts receipt is VerifiedModelCompletionResult {
    if (receipt.signatureKind !== "provider_tee") {
        throw httpError(502, `Expected a model-signed (provider_tee) receipt, got '${receipt.signatureKind}'`);
    }
}