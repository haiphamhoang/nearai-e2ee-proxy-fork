// Tiny shared helpers.
export type ErrorWithStatus = Error & { status: number };

export function httpError(status: number, message: string): ErrorWithStatus {
    return Object.assign(new Error(message), { status });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}