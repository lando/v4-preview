import { type Option, Schema } from "effect";
import {
  type MaintenanceFetch,
  fetchWithRetry,
  parseJsonSafe,
  sha256Hex,
  validateSafeHttpsUrl,
} from "./_maintenance-http.ts";
import { nextPageHref } from "./registry-http.ts";

const REGISTRY_ORIGIN = "https://registry-1.docker.io";
const MAX_TAG_PAGES = 10;
const tagPattern = /^[\w][\w.-]{0,127}$/u;
const Tag = Schema.String.check(Schema.isPattern(tagPattern));
export const dockerDigestPattern = /^sha256:[a-f0-9]{64}$/u;
const Digest = Schema.String.check(Schema.isPattern(dockerDigestPattern));
const IndexMediaTypes = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
] as const;
const accept = [
  ...IndexMediaTypes,
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");
const asToken = Schema.decodeUnknownOption(Schema.Struct({ token: Schema.NonEmptyString }));
const asTagList = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String, tags: Schema.Array(Tag) }));
const asIndex = Schema.decodeUnknownOption(
  Schema.Struct({
    schemaVersion: Schema.Literal(2),
    mediaType: Schema.Literals(IndexMediaTypes),
    manifests: Schema.Array(
      Schema.Struct({
        digest: Digest,
        platform: Schema.optionalKey(Schema.Struct({ os: Schema.String, architecture: Schema.String })),
      }),
    ),
  }),
);
const asImageManifest = Schema.decodeUnknownOption(
  Schema.Struct({ schemaVersion: Schema.Literal(2), config: Schema.Struct({ digest: Digest }) }),
);

type DockerHubRepository = {
  readonly repository: string;
  readonly label: string;
  readonly Error: new (message: string) => Error;
};

const fetchDockerHub: MaintenanceFetch = (url, init) => fetch(url, init);

export const openDockerHubRegistry = async (
  { repository, label, Error: RegistryError }: DockerHubRepository,
  fetch: MaintenanceFetch = fetchDockerHub,
) => {
  if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*\/[a-z0-9]+(?:[._-][a-z0-9]+)*$/u.test(repository)) {
    throw new RegistryError(`${label}: invalid Docker Hub repository`);
  }
  const deadlineMs = Date.now() + 120_000;
  const base = `${REGISTRY_ORIGIN}/v2/${repository}`;
  const tagList = new URL(`${base}/tags/list`);
  const request = (url: string, headers?: RequestInit["headers"]) =>
    fetchWithRetry(url, {
      fetch,
      sleep: Bun.sleep,
      now: Date.now,
      deadlineMs,
      redirect: "manual",
      readBody: "bytes",
      ...(headers === undefined ? {} : { headers }),
    });
  const read = (result: Awaited<ReturnType<typeof request>>, subject: string) => {
    if (!result.ok || result.bytes === undefined || result.status !== 200) {
      throw new RegistryError(`${label} ${subject}: ${result.ok ? `HTTP ${result.status}` : result.error}`);
    }
    return { ...result, bytes: result.bytes };
  };

  const parse = <T>(bytes: Uint8Array, decode: (value: unknown) => Option.Option<T>, subject: string) => {
    const parsed = decode(parseJsonSafe(new TextDecoder().decode(bytes)));
    if (parsed._tag === "None") throw new RegistryError(`${label}: invalid ${subject}`);
    return parsed.value;
  };

  const tokenUrl = `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repository}:pull`;
  const auth = read(await request(tokenUrl), "public authentication");
  const { token } = parse(auth.bytes, asToken, "public authentication");
  const authorization = { Authorization: `Bearer ${token}` };

  const readObject = async (path: string, expectedDigest?: string) => {
    const blob = path.startsWith("blobs/");
    let response = await request(`${base}/${path}`, { ...authorization, Accept: accept });
    if (!response.ok && response.status === 307 && blob) {
      const location = response.headers?.get("location") ?? null;
      const target = validateSafeHttpsUrl(location);
      if (target === undefined) {
        const url = location === null ? null : URL.parse(location);
        const destination = url === null ? "a missing or invalid location" : `${url.protocol}//${url.host}`;
        throw new RegistryError(`${label}: unsafe registry blob redirect to ${destination}`);
      }
      // The signed URL authorizes itself. Never send the pull token to blob storage.
      response = await request(target.href);
    }
    const result = read(response, "registry object");
    const digest = `sha256:${sha256Hex(result.bytes)}`;
    const header = result.headers.get("docker-content-digest");
    if (
      (expectedDigest !== undefined && digest !== expectedDigest) ||
      (header !== null && header !== digest) ||
      (!blob && header === null)
    ) {
      throw new RegistryError(`${label}: registry digest/body mismatch`);
    }
    return { bytes: result.bytes, digest };
  };

  const readManifest = (reference: string) => {
    if (dockerDigestPattern.test(reference)) return readObject(`manifests/${reference}`, reference);
    if (!tagPattern.test(reference)) throw new RegistryError(`${label}: invalid image tag`);
    return readObject(`manifests/${reference}`);
  };

  return {
    readImageIndex: async (reference: string) => {
      const result = await readManifest(reference);
      const index = parse(result.bytes, asIndex, "image index");
      const children = (["amd64", "arm64"] as const).map((architecture) => {
        const matches = index.manifests.filter(
          ({ platform }) => platform?.os === "linux" && platform.architecture === architecture,
        );
        const child = matches[0];
        if (matches.length !== 1 || child === undefined) {
          throw new RegistryError(
            `${label} ${reference} index requires exactly one linux/${architecture} image; found ${matches.length}.`,
          );
        }
        return { architecture, digest: child.digest };
      });
      return { digest: result.digest, children };
    },
    verifyImageManifest: async (digest: string) => {
      parse((await readManifest(digest)).bytes, asImageManifest, "image manifest");
    },
    readImageConfig: async <T>(digest: string, decode: (value: unknown) => Option.Option<T>) => {
      const { config } = parse((await readManifest(digest)).bytes, asImageManifest, "image manifest");
      const blob = await readObject(`blobs/${config.digest}`, config.digest);
      return parse(blob.bytes, decode, "image config");
    },
    listTags: async () => {
      const tags: string[] = [];
      const visited = new Set<string>();
      let url = `${tagList.href}?n=10000`;
      for (let page = 0; page < MAX_TAG_PAGES; page++) {
        if (visited.has(url)) throw new RegistryError(`${label} tag listing repeated a pagination link.`);
        visited.add(url);
        const result = read(
          await request(url, { ...authorization, Accept: "application/json" }),
          "tag listing",
        );
        const list = parse(result.bytes, asTagList, "tag listing");
        if (list.name !== repository)
          throw new RegistryError(`${label}: tag listing names another repository`);
        tags.push(...list.tags);
        const next = nextPageHref(result.headers.get("link"));
        switch (next.kind) {
          case "none":
            return tags;
          case "invalid":
            throw new RegistryError(`${label} tag listing returned an invalid pagination link.`);
          case "next": {
            const resolved = URL.parse(next.href, url);
            const target = validateSafeHttpsUrl(resolved?.href ?? null);
            if (
              target === undefined ||
              target.origin !== tagList.origin ||
              target.pathname !== tagList.pathname ||
              target.hash !== ""
            ) {
              throw new RegistryError(`${label} tag listing returned an unsafe pagination link.`);
            }
            url = target.href;
            break;
          }
          default:
            next satisfies never;
        }
      }
      throw new RegistryError(`${label} tag listing exceeded the bounded page search.`);
    },
  };
};
