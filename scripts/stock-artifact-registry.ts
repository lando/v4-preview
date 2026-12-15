import { canonicalImageReference } from "@lando/sdk/schema";
import { Schema } from "effect";
import { type MaintenanceFetch, isRedirectStatus, parseJsonSafe, sha256Hex } from "./_maintenance-http.ts";
import { makeRegistryHttp, nextPageHref } from "./registry-http.ts";

export const DAY_MS = 24 * 60 * 60 * 1_000;
export const STALE_AFTER_DAYS = 90;
const LOOKUP_DEADLINE_MS = 12 * 60 * 1_000;
const TAG_LIST_PAGE_SIZE = 1000;
const MAX_TAG_LIST_PAGES = 20;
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

export const makeArtifactRegistry = (options: LookupOptions = {}) => {
  const sleep = options.sleep ?? Bun.sleep;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const deadlineMs = options.deadlineMs ?? startedAt + LOOKUP_DEADLINE_MS;
  const { requestText, getRegistryUrl, getRegistryText, getRegistryBytes } = makeRegistryHttp({
    sleep,
    now,
    deadlineMs,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const registryBase = (registry: string, repository: string) =>
    `https://${registry === "docker.io" ? "registry-1.docker.io" : registry}/v2/${repository}`;

  const listTags = async (registry: string, repository: string) => {
    const base = registryBase(registry, repository);
    const origin = new URL(base).origin;
    const tags: string[] = [];
    let url = `${base}/tags/list?n=${TAG_LIST_PAGE_SIZE}`;
    for (let page = 0; page < MAX_TAG_LIST_PAGES; page++) {
      const result = await getRegistryUrl(base, url, "application/json");
      if (!result.ok) return { error: page === 0 ? result.error : "incomplete tag list" };
      const list = asTagList(parseJsonSafe(result.text ?? ""));
      if (list._tag === "None" || list.value.name !== repository) {
        return { error: page === 0 ? "invalid tag list" : "incomplete tag list" };
      }
      if (result.status !== 200) return { error: "incomplete tag list" };
      tags.push(...list.value.tags);
      const next = nextPageHref(result.headers.get("link"));
      if (next.kind === "invalid") return { error: "incomplete tag list" };
      if (next.kind === "none") return tags.length === 0 ? { error: "empty tag list" } : { tags };
      const nextUrl = URL.parse(next.href, url);
      if (
        nextUrl === null ||
        nextUrl.origin !== origin ||
        nextUrl.protocol !== "https:" ||
        nextUrl.port !== "" ||
        nextUrl.username !== "" ||
        nextUrl.password !== ""
      )
        return { error: "incomplete tag list" };
      url = nextUrl.href;
    }
    return { error: "incomplete tag list" };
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
      const blob = await getRegistryBytes(base, `blobs/${expectedDigest}`);
      if (!blob.ok) return { error: blob.error };
      if (`sha256:${sha256Hex(blob.bytes)}` !== expectedDigest) {
        return { error: "registry config digest mismatch" };
      }
      return { json: parseJsonSafe(new TextDecoder().decode(blob.bytes)) };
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
