import { Schema } from "effect";
import {
  type MaintenanceFetch,
  fetchWithRetry,
  isRedirectStatus,
  parseJsonSafe,
  validateSafeHttpsUrl,
} from "./_maintenance-http.ts";

const REQUEST_TIMEOUT_MS = 8_000;
const MAX_BLOB_REDIRECTS = 2;

const asToken = Schema.decodeUnknownOption(
  Schema.Struct({
    token: Schema.optionalKey(Schema.NonEmptyString),
    access_token: Schema.optionalKey(Schema.NonEmptyString),
  }),
);

const fetchRegistry: MaintenanceFetch = (url, init) => fetch(url, init);

const bearerTokenUrl = (header: string | null): URL | undefined => {
  if (!header?.toLowerCase().startsWith("bearer ")) return undefined;
  const fields = new Map(
    Array.from(header.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]+))/gu), ([, key, quoted, bare]) => [
      key,
      quoted ?? bare,
    ]),
  );
  const url = validateSafeHttpsUrl(fields.get("realm") ?? null);
  if (url === undefined) return undefined;
  for (const key of ["service", "scope"]) {
    const value = fields.get(key);
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url;
};

export type NextPageHref =
  | { readonly kind: "none" }
  | { readonly kind: "next"; readonly href: string }
  | { readonly kind: "invalid" };

// A header that mentions `next` but yields no parseable next target is invalid, never the last page.
export const nextPageHref = (header: string | null): NextPageHref => {
  if (header === null || !/\bnext\b/iu.test(header)) return { kind: "none" };
  for (const entry of header.split(/,(?=\s*<)/u)) {
    const target = /^\s*<([^<>\s]+)>/u.exec(entry);
    const rel = /;\s*rel\s*=\s*(?:"([^"]*)"|([^\s;,"]+))/iu.exec(entry.slice(target?.[0].length ?? 0));
    const rels = (rel?.[1] ?? rel?.[2] ?? "").toLowerCase().split(/\s+/u);
    if (target?.[1] !== undefined && rels.includes("next")) return { kind: "next", href: target[1] };
  }
  return { kind: "invalid" };
};

export type RegistryHttpOptions = {
  readonly fetch?: MaintenanceFetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly deadlineMs: number;
};

export const makeRegistryHttp = (options: RegistryHttpOptions) => {
  const fetchImage = options.fetch ?? fetchRegistry;
  const { sleep, now, deadlineMs } = options;
  const tokens = new Map<string, string>();

  const requestText = (url: string, headers?: Headers) =>
    fetchWithRetry(url, {
      fetch: fetchImage,
      sleep,
      now,
      deadlineMs,
      timeoutMs: REQUEST_TIMEOUT_MS,
      ...(headers === undefined ? {} : { headers }),
      redirect: "manual",
      readBody: "text",
    });

  const requestBytes = (url: string, headers?: Headers) =>
    fetchWithRetry(url, {
      fetch: fetchImage,
      sleep,
      now,
      deadlineMs,
      timeoutMs: REQUEST_TIMEOUT_MS,
      ...(headers === undefined ? {} : { headers }),
      redirect: "manual",
      readBody: "bytes",
    });

  const authorize = async (base: string, challenge: string | null): Promise<string | undefined> => {
    const tokenUrl = bearerTokenUrl(challenge);
    if (tokenUrl === undefined) return undefined;
    const result = await requestText(tokenUrl.href);
    if (!result.ok) return undefined;
    const decoded = asToken(parseJsonSafe(result.text ?? ""));
    const authorized =
      decoded._tag === "Some" ? (decoded.value.token ?? decoded.value.access_token) : undefined;
    if (authorized !== undefined) tokens.set(base, authorized);
    return authorized;
  };

  const getRegistryUrl = async (base: string, url: string, accept: string) => {
    const headers = new Headers({ Accept: accept });
    const token = tokens.get(base);
    if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
    let result = await requestText(url, headers);
    if (!result.ok && result.status === 401) {
      const authorized = await authorize(base, result.headers?.get("www-authenticate") ?? null);
      if (authorized === undefined) return result;
      headers.set("Authorization", `Bearer ${authorized}`);
      result = await requestText(url, headers);
    }
    return result;
  };

  const getRegistryText = (base: string, path: string, accept: string) =>
    getRegistryUrl(base, `${base}/${path}`, accept);

  const getRegistryBytes = async (
    base: string,
    path: string,
  ): Promise<
    { readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly error: string }
  > => {
    const url = `${base}/${path}`;
    const headers = new Headers();
    const token = tokens.get(base);
    if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
    let result = await requestBytes(url, headers);
    if (!result.ok && result.status === 401) {
      const authorized = await authorize(base, result.headers?.get("www-authenticate") ?? null);
      if (authorized === undefined) return { ok: false, error: "registry config authentication failed" };
      headers.set("Authorization", `Bearer ${authorized}`);
      result = await requestBytes(url, headers);
    }
    // Registries commonly redirect blobs to signed CDN URLs; follow only plain HTTPS
    // without credentials and let callers verify the downloaded bytes.
    for (let hops = 0; !result.ok && result.status !== undefined && isRedirectStatus(result.status); hops++) {
      if (hops >= MAX_BLOB_REDIRECTS) return { ok: false, error: "too many registry blob redirects" };
      const redirectTarget = validateSafeHttpsUrl(result.headers?.get("location") ?? null);
      if (redirectTarget === undefined) return { ok: false, error: "unsafe registry blob redirect" };
      result = await requestBytes(redirectTarget.href);
    }
    if (!result.ok || result.bytes === undefined) {
      return {
        ok: false,
        error: result.ok ? "image config body missing" : `registry config ${result.error}`,
      };
    }
    return { ok: true, bytes: result.bytes };
  };

  return { requestText, getRegistryUrl, getRegistryText, getRegistryBytes };
};
