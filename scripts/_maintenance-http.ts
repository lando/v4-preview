import { createStandaloneRedactor } from "@lando/redaction/service";

export type MaintenanceFetch = (url: string, init: RequestInit) => Promise<Response>;

const diagnosticRedactor = createStandaloneRedactor("secrets");

export const redactErrorMessage = (error: unknown): string =>
  diagnosticRedactor.redactString(error instanceof Error ? error.message : String(error));

export type RetryFetchOptions = {
  readonly fetch: MaintenanceFetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly deadlineMs: number;
  readonly timeoutMs?: number;
  readonly headers?: RequestInit["headers"];
  readonly redirect: "error" | "manual";
  readonly readBody?: "text" | "bytes" | "none";
  readonly maxBytes?: number;
};

export type RetryFetchResult =
  | {
      readonly ok: true;
      readonly status: number;
      readonly headers: Headers;
      readonly text?: string;
      readonly bytes?: Uint8Array;
    }
  | {
      readonly ok: false;
      readonly status?: number;
      readonly headers?: Headers;
      readonly error: string;
      readonly exhausted: boolean;
    };

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const MAX_RETRY_AFTER_MS = 60_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;

export const retryDelayMs = (retryAfter: string | null): number =>
  retryAfter !== null && /^\d+$/u.test(retryAfter)
    ? Math.min(Number(retryAfter) * 1_000, MAX_RETRY_AFTER_MS)
    : DEFAULT_RETRY_DELAY_MS;

export const isRedirectStatus = (status: number): boolean =>
  status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

/**
 * Validates that a redirect target or auth realm is plain HTTPS on the default port
 * with no embedded credentials.
 */
export const validateSafeHttpsUrl = (raw: string | null): URL | undefined => {
  if (raw === null) return undefined;
  const url = URL.parse(raw);
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return undefined;
  }
  return url;
};

export const sha256Hex = (bytes: ArrayBuffer | Uint8Array): string =>
  Bun.CryptoHasher.hash("sha256", bytes, "hex");

export const parseJsonSafe = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const readBoundedBytes = async (
  response: Response,
  maxBytes: number,
): Promise<{ readonly bytes?: Uint8Array; readonly tooLarge?: true }> => {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/u.test(declared) && Number(declared) > maxBytes) {
    if (response.body) await response.body.cancel().catch(() => undefined);
    return { tooLarge: true };
  }
  if (response.body === null) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    return buffer.byteLength > maxBytes ? { tooLarge: true } : { bytes: buffer };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: combined };
};

/**
 * Fetches an upstream URL with explicit redirect control, shared-deadline timeout
 * budgeting, bounded body buffering, body cancellation on non-OK responses, and one
 * retry on transport or body-read errors, HTTP 429 (honoring numeric Retry-After), or HTTP 5xx.
 */
export const fetchWithRetry = async (url: string, options: RetryFetchOptions): Promise<RetryFetchResult> => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const readBody = options.readBody ?? "text";
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  let lastError = "lookup budget exhausted";
  let lastStatus: number | undefined;
  let lastHeaders: Headers | undefined;

  for (let attempt = 0; attempt < 2; attempt++) {
    const remaining = options.deadlineMs - options.now();
    if (remaining <= 0) {
      return { ok: false, error: "lookup budget exhausted", exhausted: true };
    }
    let delayMs = DEFAULT_RETRY_DELAY_MS;
    lastStatus = undefined;
    lastHeaders = undefined;
    try {
      const response = await options.fetch(url, {
        ...(options.headers === undefined ? {} : { headers: options.headers }),
        redirect: options.redirect,
        signal: AbortSignal.timeout(Math.min(timeoutMs, remaining)),
      });
      if (response.ok) {
        if (readBody === "none") {
          return { ok: true, status: response.status, headers: response.headers };
        }
        const body = await readBoundedBytes(response, maxBytes);
        if (body.tooLarge || body.bytes === undefined) {
          return {
            ok: false,
            status: response.status,
            headers: response.headers,
            error: "response body exceeds size limit",
            exhausted: false,
          };
        }
        if (readBody === "text") {
          return {
            ok: true,
            status: response.status,
            headers: response.headers,
            text: new TextDecoder().decode(body.bytes),
          };
        }
        return { ok: true, status: response.status, headers: response.headers, bytes: body.bytes };
      }
      lastStatus = response.status;
      lastHeaders = response.headers;
      lastError = `HTTP ${response.status}`;
      const retryable = response.status === 429 || response.status >= 500;
      delayMs = retryDelayMs(response.headers.get("retry-after"));
      if (response.body) await response.body.cancel().catch(() => undefined);
      if (!retryable) {
        return {
          ok: false,
          status: response.status,
          headers: response.headers,
          error: lastError,
          exhausted: false,
        };
      }
    } catch (error) {
      lastError = redactErrorMessage(error);
    }
    if (attempt === 1) {
      return {
        ok: false,
        ...(lastStatus === undefined ? {} : { status: lastStatus }),
        ...(lastHeaders === undefined ? {} : { headers: lastHeaders }),
        error: lastError,
        exhausted: options.now() >= options.deadlineMs,
      };
    }
    const budgetLeft = options.deadlineMs - options.now();
    if (budgetLeft <= 0) {
      return { ok: false, error: "lookup budget exhausted", exhausted: true };
    }
    if (delayMs >= budgetLeft) {
      return {
        ok: false,
        ...(lastStatus === undefined ? {} : { status: lastStatus }),
        ...(lastHeaders === undefined ? {} : { headers: lastHeaders }),
        error: lastError,
        exhausted: false,
      };
    }
    await options.sleep(Math.max(0, delayMs));
  }
  return { ok: false, error: lastError, exhausted: options.now() >= options.deadlineMs };
};
