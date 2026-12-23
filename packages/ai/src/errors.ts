/**
 * Why a request to a model failed, in words the server can act on without knowing which SDK raised it:
 *
 * - `key`: the provider refused the key (401, 403). The server turns AI off for the workspace and tells its admins.
 * - `busy`: the provider is rate limiting us (429); `retryAfterS` when it said how long to wait.
 * - `unavailable`: the provider or endpoint failed (5xx, overloaded, a dropped or timed-out connection).
 * - `rejected`: it refused this request (400, 404, 413, 422): a model it doesn't have, say, or input too long.
 * - `cancelled`: our own signal stopped it.
 * - `invalid`: what came back wasn't what the interface promises (a tool call whose input isn't JSON, a body over the size limit).
 */
export type AiErrorCode = "key" | "busy" | "unavailable" | "rejected" | "cancelled" | "invalid";

export class AiError extends Error {
  override name = "AiError";
  readonly code: AiErrorCode;
  readonly retryAfterS: number | null;
  constructor(code: AiErrorCode, message: string, retryAfterS: number | null = null) {
    super(message);
    this.code = code;
    this.retryAfterS = retryAfterS;
  }
}

/** The fields both SDKs' API errors carry. */
type ApiErrorLike = { status?: number | undefined; headers?: Headers | undefined };

/** Seconds from a retry-after header: a whole number of seconds only, capped at an hour. */
export function retryAfter(headers: Headers | undefined): number | null {
  const value = headers?.get("retry-after")?.trim();
  if (value === undefined || !/^[0-9]{1,6}$/.test(value)) return null;
  return Math.min(Number(value), 3600);
}

/** An AiError for an HTTP status from the provider. */
export function fromStatus(status: number | undefined, headers: Headers | undefined, provider: string): AiError {
  if (status === 401 || status === 403) return new AiError("key", `${provider} refused the key (${status})`);
  if (status === 429) return new AiError("busy", `${provider} is rate limiting requests`, retryAfter(headers));
  if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 409) return new AiError("rejected", `${provider} refused the request (${status})`);
  return new AiError("unavailable", status === undefined ? `${provider} couldn't be reached` : `${provider} failed (${status})`);
}

/**
 * Turns whatever an SDK threw into an AiError. `isAbort` and `isApiError` are the SDK's own classes, checked with
 * instanceof, never by message. An abort is a cancel only when our signal fired: the SDK's own timeout is unavailable.
 */
export function classify(error: unknown, signal: AbortSignal, provider: string, isAbort: (e: unknown) => boolean, isApiError: (e: unknown) => e is ApiErrorLike): AiError {
  if (error instanceof AiError) return error;
  if (signal.aborted) return new AiError("cancelled", "cancelled");
  if (isAbort(error)) return new AiError("unavailable", `${provider} took too long`);
  if (isApiError(error)) return fromStatus(error.status, error.headers, provider);
  return new AiError("unavailable", `${provider} couldn't be reached`);
}
