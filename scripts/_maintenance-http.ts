export type MaintenanceFetch = (url: string, init: RequestInit) => Promise<Response>;

export type RetryFetchOptions = {
  readonly fetch: MaintenanceFetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly deadlineMs: number;
  readonly timeoutMs?: number;
  readonly headers?: RequestInit["headers"];
  readonly redirect: "error" | "manual";
  readonly readBody?: "text" | "bytes" | "none";
};

export type RetryFetchResult =
  | {
      readonly ok: true;
      readonly status: number;
      readonly headers: Headers;
      readonly text?: string;
      readonly bytes?: ArrayBuffer;
    }
  | {
      readonly ok: false;
      readonly status?: number;
      readonly headers?: Headers;
      readonly error: string;
      readonly exhausted: boolean;
    };

const DEFAULT_TIMEOUT_MS = 8_000;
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

/**
 * Fetches an upstream URL with explicit redirect control, shared-deadline timeout
 * budgeting, body cancellation on non-OK responses, and one retry on transport or
 * body-read errors, HTTP 429 (honoring numeric Retry-After), or HTTP 5xx.
 */
export const fetchWithRetry = async (url: string, options: RetryFetchOptions): Promise<RetryFetchResult> => {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const readBody = options.readBody ?? "text";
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
        if (readBody === "text") {
          const text = await response.text();
          return { ok: true, status: response.status, headers: response.headers, text };
        }
        if (readBody === "bytes") {
          const bytes = await response.arrayBuffer();
          return { ok: true, status: response.status, headers: response.headers, bytes };
        }
        return { ok: true, status: response.status, headers: response.headers };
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
      lastError = error instanceof Error ? error.message : String(error);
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
    if (budgetLeft <= 0 || delayMs >= budgetLeft) {
      return { ok: false, error: "lookup budget exhausted", exhausted: true };
    }
    await options.sleep(Math.max(0, delayMs));
  }
  return { ok: false, error: lastError, exhausted: options.now() >= options.deadlineMs };
};
