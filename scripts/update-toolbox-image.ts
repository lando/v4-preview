#!/usr/bin/env bun
import { resolve } from "node:path";
import { Schema } from "effect";
import { writeFormattedOutput } from "./_codegen-output.ts";
import {
  TOOLBOX_IMAGE_PATH,
  type ToolboxImagePin,
  ToolboxImageUpdateError,
  newestToolboxTag,
  parseToolboxImagePin,
  renderToolboxImagePin,
  toolboxTagPointRelease,
} from "./toolbox-image.ts";

const Token = Schema.Struct({ token: Schema.NonEmptyString });
const TagList = Schema.Struct({ tags: Schema.Array(Schema.String) });
const Digest = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/u));
const Index = Schema.Struct({
  schemaVersion: Schema.Literal(2),
  mediaType: Schema.Literals([
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
  ]),
  manifests: Schema.Array(
    Schema.Struct({
      digest: Digest,
      platform: Schema.optionalKey(Schema.Struct({ os: Schema.String, architecture: Schema.String })),
    }),
  ),
});
const accept =
  "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";
const MAX_TAG_PAGES = 10;

export type ToolboxFetch = (url: string, init?: RequestInit) => Promise<Response>;

// Scripts own their HTTP egress; the shipped runtime uses @lando/http-client.
const toolboxFetch: ToolboxFetch = (url, init) =>
  fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(30_000) });

const sha256Digest = (body: Uint8Array): string => `sha256:${Bun.CryptoHasher.hash("sha256", body, "hex")}`;

export const refreshToolboxImagePin = async (
  previous: ToolboxImagePin,
  options: {
    readonly request?: ToolboxFetch;
    readonly warn?: (message: string) => void;
  } = {},
): Promise<ToolboxImagePin> => {
  const { request = toolboxFetch, warn = (message) => process.stderr.write(`${message}\n`) } = options;

  const tokenResponse = await request(
    "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/debian:pull",
  );
  if (!tokenResponse.ok) {
    throw new ToolboxImageUpdateError(`Docker public authentication: HTTP ${tokenResponse.status}`);
  }
  const { token } = Schema.decodeUnknownSync(Token)(await tokenResponse.json());
  const registry = async (path: string, expectedDigest?: string) => {
    const url = path.startsWith("https://") ? path : `https://registry-1.docker.io/v2/library/debian/${path}`;
    const response = await request(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: accept },
    });
    if (!response.ok) {
      throw new ToolboxImageUpdateError(`Debian registry ${path}: HTTP ${response.status}`);
    }
    // Hash the raw bytes the registry sent; decoding first could normalize
    // them and digest something other than the named manifest.
    const bytes = new Uint8Array(await response.arrayBuffer());
    const body = new TextDecoder().decode(bytes);
    const digest = sha256Digest(bytes);
    const header = response.headers.get("docker-content-digest");
    if (
      (expectedDigest !== undefined && digest !== expectedDigest) ||
      (header !== null && header !== digest) ||
      (path.startsWith("manifests/") && header === null)
    ) {
      throw new ToolboxImageUpdateError(`Debian registry ${path}: digest/body mismatch`);
    }
    return { body, digest, link: response.headers.get("link") };
  };

  const resolveIndex = async (tag: string): Promise<ToolboxImagePin> => {
    const index = await registry(`manifests/${tag}`);
    const parsed = Schema.decodeUnknownSync(Index)(JSON.parse(index.body));
    for (const arch of ["amd64", "arm64"] as const) {
      const children = parsed.manifests.filter(
        ({ platform }) => platform?.os === "linux" && platform.architecture === arch,
      );
      const child = children[0];
      if (children.length !== 1 || child === undefined) {
        throw new ToolboxImageUpdateError(
          `Debian ${tag} index requires exactly one linux/${arch} image; found ${children.length}.`,
        );
      }
      await registry(`manifests/${child.digest}`, child.digest);
    }
    return { tag, digest: index.digest };
  };

  const tags: string[] = [];
  let page: string | undefined = "tags/list?n=10000";
  for (let count = 0; page !== undefined; count += 1) {
    if (count >= MAX_TAG_PAGES) {
      throw new ToolboxImageUpdateError("Debian tag listing exceeded the bounded page search.");
    }
    const result = await registry(page);
    tags.push(...Schema.decodeUnknownSync(TagList)(JSON.parse(result.body)).tags);
    const next = /<([^>]+)>;\s*rel="next"/u.exec(result.link ?? "")?.[1];
    if (next === undefined) break;
    const target = URL.parse(next, "https://registry-1.docker.io");
    if (target === null || target.protocol !== "https:" || target.host !== "registry-1.docker.io") {
      throw new ToolboxImageUpdateError("Debian tag listing returned an unsafe pagination link.");
    }
    page = target.href;
  }

  const newest = newestToolboxTag(tags);
  if (newest === undefined) {
    throw new ToolboxImageUpdateError("No Debian 12.x-slim point-release tag found in the registry listing.");
  }
  if (toolboxTagPointRelease(newest) < toolboxTagPointRelease(previous.tag)) {
    warn(`Newest Debian point release ${newest} is older than the pinned ${previous.tag}; keeping the pin.`);
    return resolveIndex(previous.tag);
  }
  return resolveIndex(newest);
};

if (import.meta.main) {
  if (process.argv.length > 2) throw new TypeError("Usage: bun run update:toolbox-image");
  const path = resolve(import.meta.dirname, "..", TOOLBOX_IMAGE_PATH);
  const source = await Bun.file(path).text();
  const previous = parseToolboxImagePin(source);
  const candidate = await refreshToolboxImagePin(previous);
  if (Bun.deepEquals(previous, candidate)) {
    process.stdout.write(`Verified Toolbox image pin ${previous.tag}; no changes.\n`);
  } else {
    await writeFormattedOutput(path, renderToolboxImagePin(source, candidate));
    process.stdout.write(`Updated ${TOOLBOX_IMAGE_PATH} to debian:${candidate.tag}@${candidate.digest}.\n`);
  }
}
