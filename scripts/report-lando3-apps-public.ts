import { lstat, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isPathWithin, makeLandoPaths } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { isErrnoCode } from "@lando/sdk/errors";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { Schema } from "effect";
import { CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES } from "../core/src/cli/commands/app-config-translate-read.ts";
import { LANDO3_LAYER_BASENAMES } from "../plugins/lando3/src/contract.ts";
import { fetchWithRetry } from "./_maintenance-http.ts";

const layerFiles = LANDO3_LAYER_BASENAMES.map(([, stem]) => `${stem}.yml`);
const PublicApp = Schema.Struct({
  repository: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+\/[a-z0-9_.-]+$/iu)),
  commit: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/u)),
  directory: Schema.String.check(Schema.isPattern(/^(?:[a-z0-9_. -]+(?:\/[a-z0-9_. -]+)*)?$/iu)),
  files: Schema.Array(Schema.String),
});
const decodeManifest = Schema.decodeUnknownSync(Schema.Array(PublicApp));
type PublicApp = typeof PublicApp.Type;

class PublicSampleError extends Error {
  override readonly name = "PublicSampleError";
}

async function resolveCachePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
    return join(await resolveCachePath(dirname(path)), basename(path));
  }
}

const infoIfPresent = (path: string) =>
  lstat(path).catch((error: unknown) => {
    if (!isErrnoCode(error, "ENOENT")) throw error;
    return undefined;
  });

async function cacheApp(cache: string, app: PublicApp) {
  const subpath = app.directory ? `/${app.directory.split("/").map(encodeURIComponent).join("/")}` : "";
  const source = `${app.repository}/${app.commit}${subpath}`;
  const url = `https://github.com/${app.repository}/tree/${app.commit}${subpath}`;
  const root = join(cache, sha256Hex(JSON.stringify([source, app.files])));
  const entry = await infoIfPresent(root);
  if (entry && !entry.isDirectory()) return { url, root: undefined };

  const downloads = new Map<string, Uint8Array>();
  for (const file of app.files) {
    const target = join(root, file);
    const existing = await infoIfPresent(target);
    if (existing?.isFile() && existing.size <= CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES) continue;
    if (existing) return { url, root: undefined };
    const result = await fetchWithRetry(`https://raw.githubusercontent.com/${source}/${file}`, {
      fetch: (url, init) => fetch(url, init),
      sleep: Bun.sleep,
      now: Date.now,
      deadlineMs: Date.now() + 15_000,
      redirect: "error",
      readBody: "bytes",
      maxBytes: CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES,
    });
    if (!result.ok || result.status !== 200 || result.bytes === undefined) return { url, root: undefined };
    downloads.set(target, result.bytes);
  }

  // Download every missing layer before publishing any. A failed sibling must not turn a set into a scan.
  if (downloads.size > 0) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    for (const [target, bytes] of downloads) await writeFileAtomic(target, bytes);
  }
  return { url, root };
}

export async function preparePublicApps(manifest: unknown) {
  const apps = decodeManifest(manifest, { onExcessProperty: "error" });
  let previous = "";
  for (const app of apps) {
    const repository = app.repository.toLowerCase();
    if (
      repository <= previous ||
      repository.startsWith("lando/") ||
      /(?:^|\/)\.{1,2}(?:\/|$)/u.test(`${repository}/${app.directory}`) ||
      !app.files.includes(".lando.yml") ||
      new Set(app.files).size !== app.files.length ||
      app.files.some((file) => !layerFiles.includes(file))
    ) {
      throw new PublicSampleError("Invalid public Lando 3 sample entry.");
    }
    previous = repository;
  }
  if (apps.length === 0) throw new PublicSampleError("Empty public Lando 3 sample.");

  const cache = await resolveCachePath(join(makeLandoPaths().roots.userCacheRoot, "dev", "lando3-public"));
  if (isPathWithin(await realpath(resolve(import.meta.dir, "..")), cache)) {
    throw new PublicSampleError("The public Lando 3 cache must be outside the repository.");
  }
  const paths = new Map<string, string>();
  const unavailable: string[] = [];
  const concurrency = 8;
  for (let offset = 0; offset < apps.length; offset += concurrency) {
    const batch = await Promise.all(
      apps.slice(offset, offset + concurrency).map((app) => cacheApp(cache, app)),
    );
    for (const { url, root } of batch) {
      if (root === undefined) unavailable.push(url);
      else paths.set(root, url);
    }
  }
  return { paths, unavailable, pinned: apps.length };
}
