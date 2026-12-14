// Maps any thrown value onto an OpenAI-style HTTP error description.
import { getSdkError, isVerificationError } from "@nearai/inference-sdk/node";
import type { StatusedError } from "./utils.js";

export interface HttpError {
    status: number;
    type: string;
    code?: string;
    message: string;
}

const CLIENT_CLOSED: HttpError = { status: 499, type: "client_closed", message: "Client closed request" };

export function toHttpError(err: unknown): HttpError {
    // getSdkError unwraps SDK errors from the OpenAI client's cause chain.
    const sdk = getSdkError(err);
    if (sdk) {
        return {
            status: 502,
            type: isVerificationError(sdk) ? "verification_error" : "near_api_error",
            code: sdk.failure.code,
            message: sdk.message,
        };
    }

    if (err instanceof Error) {
        if (err.name === "AbortError" || err.name === "APIUserAbortError") return CLIENT_CLOSED;

        const code = (err as { code?: unknown }).code;
        if (code === "ABORT_ERR") return CLIENT_CLOSED;

        const status = (err as Partial<StatusedError>).status;
        if (typeof status === "number") {
            return {
                status,
                type: "upstream_error",
                code: typeof code === "string" ? code : undefined,
                message: err.message,
            };
        }
        return { status: 502, type: "proxy_error", message: err.message };
    }

    return { status: 502, type: "proxy_error", message: "Unknown error" };
}