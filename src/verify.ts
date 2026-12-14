// Receipt verification.
import { client } from "./config.js";
import { getSdkError, isVerificationError, type VerifiedCompletionResult, type VerifiedModelCompletionResult } from "@nearai/inference-sdk/node";
import { httpError } from "./utils.js";

// Receipt lookup can fail transiently; retry. Cryptographic failures are final.
export async function verifyReceipt(id: string): Promise<VerifiedCompletionResult> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            return await client.verifyResponse(id);
        } catch (err) {
            lastErr = err;
            const sdk = getSdkError(err);
            if (sdk && isVerificationError(sdk)) throw err;
            if (attempt < 3) await new Promise((r) => setTimeout(r, 400 * attempt));
        }
    }
    throw lastErr;
}

export function requireProviderTee(receipt: VerifiedCompletionResult): asserts receipt is VerifiedModelCompletionResult {
    if (receipt.signatureKind !== "provider_tee") {
        throw httpError(502, `Expected a model-signed (provider_tee) receipt, got '${receipt.signatureKind}'`);
    }
}