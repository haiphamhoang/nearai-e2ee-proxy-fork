// Error mapping: SDK/JS errors -> HTTP-style error objects.
import { getSdkError, isVerificationError } from "@nearai/inference-sdk/node";
import type { ErrorWithStatus } from "./utils.js";

export interface HttpError {
    status: number;
    type: string;
    code?: string;
    message: string;
}

export function toHttpError(err: unknown): HttpError {
    const sdk = getSdkError(err); // unwraps SDK errors from the OpenAI client's cause chain
    if (sdk) {
        return {
            status: 502,
            type: isVerificationError(sdk) ? "verification_error" : "near_api_error",
            code: sdk.failure.code,
            message: sdk.message,
        };
    }
    if (err instanceof Error) {
        if (err.name === "AbortError" || err.name === "APIUserAbortError") {
            return { status: 499, type: "client_closed", message: "Client closed request" };
        }
        const status = (err as Partial<ErrorWithStatus>).status;
        const code = (err as { code?: unknown }).code;
        if (code === "ABORT_ERR") return { status: 499, type: "client_closed", message: "Client closed request" };
        if (typeof status === "number") {
            return { status, type: "upstream_error", code: typeof code === "string" ? code : undefined, message: err.message };
        }
        return { status: 502, type: "proxy_error", message: err.message };
    }
    return { status: 502, type: "proxy_error", message: "Unknown error" };
}