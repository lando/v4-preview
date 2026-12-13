import { canonicalImageReference } from "@lando/sdk/schema";
import { Schema } from "effect";
import {
  type MaintenanceFetch,
  fetchWithRetry,
  isRedirectStatus,
  parseJsonSafe,
  sha256Hex,
  validateSafeHttpsUrl,
} from "./_maintenance-http.ts";

export const DAY_MS = 24 * 60 * 60 * 1_000;
export const STALE_AFTER_DAYS = 90;
const LOOKUP_DEADLINE_MS = 12 * 60 * 1_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_BLOB_REDIRECTS = 2;
const ZERO_TIME_MS = Date.parse("0001-01-01T00:00:00Z");
const MANIFEST_ACCEPT =
  "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";
const DIGEST = /^sha256:[a-f0-9]{64}$/u;
const IMAGE_ADDRESS =
  /^(?<registry>[\w.:-]+)\/(?<repository>[a-z0-9]+(?:[._/-]+[a-z0-9]+)*)(?::(?<tag>[\w][\w.-]*))?(?:@(?<digest>sha256:[a-f0-9]{64}))?$/u;

export const imageAddress = (ref: string) => IMAGE_ADDRESS.exec(canonicalImageReference(ref))?.groups;
const asTagList = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.String,
    tags: Schema.Array(Schema.String.check(Schema.isPattern(/^[\w][\w.-]{0,127}$/u))),
  }),
);
const asHubTimestamp = Schema.decodeUnknownOption(Schema.Struct({ last_updated: Schema.String }));
const asConfig = Schema.decodeUnknownOption(Schema.Struct({ created: Schema.String }));
const asManifest = Schema.decodeUnknownOption(
  Schema.Struct({ config: Schema.Struct({ digest: Schema.String.check(Schema.isPattern(DIGEST)) }) }),
);
const asIndex = Schema.decodeUnknownOption(
  Schema.Struct({
    manifests: Schema.Array(
      Schema.Struct({
        digest: Schema.String.check(Schema.isPattern(DIGEST)),
        platform: Schema.optionalKey(Schema.Struct({ os: Schema.String, architecture: Schema.String })),
      }),
    ),
  }),
);
const asToken = Schema.decodeUnknownOption(
  Schema.Struct({
    token: Schema.optionalKey(Schema.NonEmptyString),
    access_token: Schema.optionalKey(Schema.NonEmptyString),
  }),
);

export type TagLookup = {
  readonly tag: string;
} & (
  | {
      readonly verdict: "fresh" | "stale";
      readonly rebuiltAtMs: number;
      readonly source: "hub-last-updated" | "registry-config-created";
    }
  | { readonly verdict: "unknown"; readonly detail: string }
);

export type LookupOptions = {
  readonly fetch?: MaintenanceFetch;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly deadlineMs?: number;
};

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

export const makeArtifactRegistry = (options: LookupOptions = {}) => {
  const fetchImage = options.fetch ?? fetchRegistry;
  const sleep = options.sleep ?? Bun.sleep;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const deadlineMs = options.deadlineMs ?? startedAt + LOOKUP_DEADLINE_MS;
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

  const getRegistryText = async (base: string, path: string, accept: string) => {
    const url = `${base}/${path}`;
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

  const registryBase = (registry: string, repository: string) =>
    `https://${registry === "docker.io" ? "registry-1.docker.io" : registry}/v2/${repository}`;

  const listTags = async (registry: string, repository: string) => {
    const result = await getRegistryText(registryBase(registry, repository), "tags/list", "application/json");
    if (!result.ok) return { error: result.error };
    const list = asTagList(parseJsonSafe(result.text ?? ""));
    if (list._tag === "None" || list.value.name !== repository) return { error: "invalid tag list" };
    if (!list.value.tags.length) return { error: "empty tag list" };
    // Never treat a partial listing as evidence that the pinned tag disappeared.
    if (result.status !== 200 || result.headers.has("link")) return { error: "incomplete tag list" };
    return { tags: list.value.tags };
  };

  const observe = async (ref: string) => {
    // Only the requested tag or manifest can establish a 404. A failed child
    // manifest or config fetch says nothing about whether the pin exists.
    let targetStatus: "found" | "not-found" | "unavailable" = "unavailable";
    const unknown = (detail: string) => ({
      targetStatus,
      age: {
        tag: ref,
        verdict: "unknown",
        detail: now() >= deadlineMs ? "lookup budget exhausted" : detail,
      } satisfies TagLookup,
    });
    const dated = (timestamp: string | undefined, source: "hub-last-updated" | "registry-config-created") => {
      const rebuiltAtMs = timestamp === undefined ? Number.NaN : Date.parse(timestamp);
      if (!Number.isFinite(rebuiltAtMs) || rebuiltAtMs <= ZERO_TIME_MS) {
        return unknown(
          source === "hub-last-updated" ? "Docker Hub last_updated missing" : "image config created missing",
        );
      }
      return {
        targetStatus,
        age: {
          tag: ref,
          rebuiltAtMs,
          verdict: startedAt - rebuiltAtMs > STALE_AFTER_DAYS * DAY_MS ? "stale" : "fresh",
          source,
        } satisfies TagLookup,
      };
    };
    if (now() >= deadlineMs) return unknown("lookup budget exhausted");
    const { registry, repository, tag, digest } = imageAddress(ref) ?? {};
    const target = digest ?? tag;
    if (registry === undefined || repository === undefined || target === undefined) {
      return unknown("unparseable image reference");
    }
    if (registry === "docker.io" && digest === undefined) {
      const result = await requestText(
        `https://hub.docker.com/v2/repositories/${repository}/tags/${encodeURIComponent(target)}`,
      );
      if (!result.ok) {
        if (result.status === 404) targetStatus = "not-found";
        if (result.exhausted) return unknown("lookup budget exhausted");
        if (result.status !== undefined && isRedirectStatus(result.status)) {
          return unknown(`Docker Hub redirect rejected (HTTP ${result.status})`);
        }
        return unknown(
          result.status === undefined
            ? "Docker Hub lookup failed"
            : result.status >= 400
              ? `Docker Hub HTTP ${result.status}`
              : `Docker Hub ${result.error}`,
        );
      }
      const timestamp = asHubTimestamp(parseJsonSafe(result.text ?? ""));
      if (timestamp._tag === "Some") targetStatus = "found";
      return dated(timestamp._tag === "Some" ? timestamp.value.last_updated : undefined, "hub-last-updated");
    }

    const base = registryBase(registry, repository);

    const getVerifiedBlobJson = async (
      expectedDigest: string,
    ): Promise<{ readonly json?: unknown; readonly error?: string }> => {
      const url = `${base}/blobs/${expectedDigest}`;
      const headers = new Headers();
      const token = tokens.get(base);
      if (token !== undefined) headers.set("Authorization", `Bearer ${token}`);
      let result = await requestBytes(url, headers);
      if (!result.ok && result.status === 401) {
        const authorized = await authorize(base, result.headers?.get("www-authenticate") ?? null);
        if (authorized === undefined) return { error: "registry config authentication failed" };
        headers.set("Authorization", `Bearer ${authorized}`);
        result = await requestBytes(url, headers);
      }
      // Registries commonly redirect blobs to signed CDN URLs; follow only plain HTTPS
      // without credentials and verify the downloaded bytes against expectedDigest below.
      for (
        let hops = 0;
        !result.ok && result.status !== undefined && isRedirectStatus(result.status);
        hops++
      ) {
        if (hops >= MAX_BLOB_REDIRECTS) return { error: "too many registry blob redirects" };
        const redirectTarget = validateSafeHttpsUrl(result.headers?.get("location") ?? null);
        if (redirectTarget === undefined) return { error: "unsafe registry blob redirect" };
        result = await requestBytes(redirectTarget.href);
      }
      if (!result.ok || result.bytes === undefined) {
        return { error: result.ok ? "image config body missing" : `registry config ${result.error}` };
      }
      if (`sha256:${sha256Hex(result.bytes)}` !== expectedDigest) {
        return { error: "registry config digest mismatch" };
      }
      return { json: parseJsonSafe(new TextDecoder().decode(result.bytes)) };
    };

    const manifestUrl = (reference: string) =>
      `manifests/${DIGEST.test(reference) ? reference : encodeURIComponent(reference)}`;
    const result = await getRegistryText(base, manifestUrl(target), MANIFEST_ACCEPT);
    if (!result.ok) {
      if (result.status === 404) targetStatus = "not-found";
      return unknown(
        result.status !== undefined && isRedirectStatus(result.status)
          ? "registry config digest missing"
          : `registry manifest ${result.error}`,
      );
    }
    const body = parseJsonSafe(result.text ?? "");
    let manifest = asManifest(body);
    if (manifest._tag === "None") {
      const index = asIndex(body);
      if (index._tag === "Some") {
        targetStatus = "found";
        const linux = index.value.manifests.filter(({ platform }) => platform?.os === "linux");
        const child = linux.find(({ platform }) => platform?.architecture === "amd64") ?? linux[0];
        if (child !== undefined) {
          const childResult = await getRegistryText(base, manifestUrl(child.digest), MANIFEST_ACCEPT);
          if (childResult.ok) manifest = asManifest(parseJsonSafe(childResult.text ?? ""));
        }
      }
    }
    if (manifest._tag === "None") return unknown("registry config digest missing");
    targetStatus = "found";
    const blob = await getVerifiedBlobJson(manifest.value.config.digest);
    if (blob.error !== undefined) return unknown(blob.error);
    const config = asConfig(blob.json);
    return dated(config._tag === "Some" ? config.value.created : undefined, "registry-config-created");
  };
  return { observe, listTags };
};

export const makeStockArtifactLookup = (options?: LookupOptions) => {
  const { observe } = makeArtifactRegistry(options);
  return async (ref: string): Promise<TagLookup> => (await observe(ref)).age;
};
