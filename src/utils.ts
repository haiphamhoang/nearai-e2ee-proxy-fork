// Tiny shared helpers.

/** An Error carrying the HTTP status the proxy should reply with. */
export type StatusedError = Error & { status: number };

export function httpError(status: number, message: string): StatusedError {
    return Object.assign(new Error(message), { status });
}

/** True for plain objects (not arrays, not null). */
export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));