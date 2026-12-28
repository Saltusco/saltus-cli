export const DEFAULT_TIMEOUT_MS = 15_000;
/** The most of a response body the CLI reads (API and npm registry). Anything larger is dropped. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

/**
 * Reads a response body as UTF-8 text, at most `max` bytes. Returns null, and stops reading, as
 * soon as the body (or its declared Content-Length) is larger than that.
 */
export async function readCapped(response: Response, max: number = MAX_RESPONSE_BYTES): Promise<string | null> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export type ApiErrorKind = "network" | "timeout" | "redirect";

/** A failure to get an HTTP response. Messages are user-friendly and never contain keys or response bodies. */
export class ApiError extends Error {
  constructor(readonly kind: ApiErrorKind) {
    super(
      kind === "network"
        ? "Could not reach Saltus. Check your internet connection and try again."
        : kind === "timeout"
          ? "Saltus took too long to respond. Please try again."
          : "Saltus answered with an unexpected redirect, so the CLI stopped. Please try again later.",
    );
    this.name = "ApiError";
  }
}

export interface ApiResponse {
  readonly status: number;
  /** Parsed JSON body, or null if the body was empty or not JSON. */
  readonly data: unknown;
  /** Seconds from a numeric Retry-After header (sent with 429), if present. */
  readonly retryAfterSeconds?: number;
}

export interface RequestOptions {
  readonly body?: unknown;
  /** Sent as a Bearer token, only ever to this client's own origin. */
  readonly key?: string;
  /** An invite code, sent only when creating an account. */
  readonly invite?: string | undefined;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/**
 * A minimal JSON client for the Saltus CLI API, built on Node's fetch.
 * - every request has a timeout
 * - redirects are never followed, so the key can never be forwarded to another host
 * - the Authorization header is only attached to requests for the configured origin
 */
export class ApiClient {
  readonly origin: string;

  constructor(
    baseUrl: string,
    private readonly version: string,
    private readonly timeoutMs: number = DEFAULT_TIMEOUT_MS,
  ) {
    this.origin = new URL(baseUrl).origin;
  }

  async request(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, options: RequestOptions = {}): Promise<ApiResponse> {
    if (!path.startsWith("/api/v1/cli/") && !(method === "POST" && options.key === undefined && ["/api/v1/signup", "/api/v1/signup-confirm"].includes(path))) throw new Error("Unexpected API path.");
    const url = new URL(path, this.origin);
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": `saltus-cli/${this.version}`,
    };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (options.invite && path === "/api/v1/signup") headers["X-Saltus-Invite"] = options.invite;
    if (options.key !== undefined) {
      if (url.origin !== this.origin) throw new Error("Refusing to send credentials to another host.");
      headers.Authorization = `Bearer ${options.key}`;
    }

    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

    const fail = (error: unknown): never => {
      if (options.signal?.aborted) throw error; // Ctrl+C: let the caller report "Cancelled."
      throw new ApiError(timeout.aborted ? "timeout" : "network");
    };

    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: options.body === undefined ? null : JSON.stringify(options.body),
        redirect: "manual",
        signal,
      });
    } catch (error) {
      return fail(error);
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new ApiError("redirect");
    }

    // A body over MAX_RESPONSE_BYTES is not read further; it counts as no (or unusable) data.
    let text: string;
    try {
      text = (await readCapped(response)) ?? "";
    } catch (error) {
      return fail(error);
    }
    let data: unknown = null;
    if (text && (response.headers.get("content-type") ?? "").includes("json")) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    const retryAfter = response.headers.get("retry-after") ?? "";
    return /^\d{1,6}$/.test(retryAfter)
      ? { status: response.status, data, retryAfterSeconds: Number(retryAfter) }
      : { status: response.status, data };
  }
}

/**
 * The server's `detail` message (a string, or an object with `message` or `code`),
 * with control characters (terminal escapes) removed. "" if there is none.
 */
export function detailText(data: unknown, max = 200): string {
  const detail = field(data, "detail");
  const text = typeof detail === "string" ? detail : (stringField(detail, "message") ?? stringField(detail, "code") ?? "");
  return text.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** Reads a field from an unknown JSON object. */
export function field(data: unknown, name: string): unknown {
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>)[name] : undefined;
}

export function stringField(data: unknown, name: string): string | undefined {
  const value = field(data, name);
  return typeof value === "string" ? value : undefined;
}

export function numberField(data: unknown, name: string): number | undefined {
  const value = field(data, name);
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
