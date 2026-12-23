import type { Dirent } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { isPathWithin } from "@lando/paths";
import { type LegacyDocument, parseLegacyLandofile } from "@lando/sdk/landofile";
import { type ConfigTranslateDocument, PortablePath } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { orderSourcePaths } from "../core/src/cli/commands/app-config-translate-document-set.ts";
import {
  CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES,
  readTranslateDocuments,
} from "../core/src/cli/commands/app-config-translate-read.ts";
import { resolveContainedSourcePath } from "../core/src/cli/commands/app-config-translate-sources.ts";
import { LANDO3_LAYER_BASENAMES } from "../plugins/lando3/src/contract.ts";

const layerFiles = new Set(LANDO3_LAYER_BASENAMES.map(([, stem]) => `${stem}.yml`));
const pruned = new Set([".git", ".hg", ".svn", "node_modules", "vendor", "tmp", ".tmp", ".cache"]);
type SkipReason = "unreadable-directory" | "unreadable-layer" | "oversized-layer" | "unsafe-layer";

export async function resolveScanRoots(inputs: readonly string[]): Promise<readonly string[]> {
  const roots = new Set<string>();
  const ordered: string[] = [];
  for (const input of inputs) {
    try {
      const path = resolve(input);
      if (!(await lstat(path)).isDirectory()) return [];
      roots.add(await realpath(path));
    } catch {
      return [];
    }
  }
  for (const root of [...roots].sort((a, b) => a.length - b.length || (a < b ? -1 : 1))) {
    if (!ordered.some((other) => isPathWithin(other, root))) ordered.push(root);
  }
  return ordered;
}

interface AppFiles {
  readonly root: string;
  readonly paths: readonly PortablePath[];
}

export async function* walkApps(
  root: string,
  policy: { readonly exclude: ReadonlySet<string>; readonly skip: (reason: SkipReason) => void },
): AsyncGenerator<AppFiles> {
  if (pruned.has(basename(root)) || policy.exclude.has(basename(root))) return;
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    policy.skip("unreadable-directory");
    return;
  }
  const paths = entries
    .filter((entry) => layerFiles.has(entry.name) && (entry.isFile() || entry.isSymbolicLink()))
    .map(({ name }) => PortablePath.make(name));
  if (paths.length > 0) yield { root, paths: orderSourcePaths(paths) };
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory()) yield* walkApps(join(root, entry.name), policy);
  }
}

export async function readAppDocuments(app: AppFiles, skip: (reason: SkipReason) => void) {
  const documents: ConfigTranslateDocument[] = [];
  for (const path of app.paths) {
    const resolved = await Effect.runPromise(resolveContainedSourcePath(app.root, path).pipe(Effect.result));
    if (Result.isFailure(resolved)) {
      skip("unsafe-layer");
      continue;
    }
    const info = await stat(resolved.success).catch(() => undefined);
    if (!info?.isFile() || info.size > CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES) {
      skip(info === undefined ? "unreadable-layer" : info.isFile() ? "oversized-layer" : "unsafe-layer");
      continue;
    }
    const read = await Effect.runPromise(
      readTranslateDocuments(app.root, [path], [path]).pipe(Effect.result),
    );
    if (Result.isFailure(read)) {
      skip(
        read.failure.message ===
          `Translation source ${path} exceeds ${CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES} bytes.`
          ? "oversized-layer"
          : "unreadable-layer",
      );
    } else documents.push(...read.success);
  }
  return documents;
}

export function snapshot(documents: readonly ConfigTranslateDocument[]) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const identity = new Bun.CryptoHasher("sha256");
  const parsed = new Map<string, LegacyDocument>();
  for (const document of documents) {
    let digest = document.contentDigest;
    try {
      const raw = decoder.decode(document.bytes);
      const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
      const content = raw.slice(bom.length);
      const result = Effect.runSync(
        parseLegacyLandofile({ mode: "legacy", file: document.sourceId, content }).pipe(Effect.result),
      );
      if (Result.isSuccess(result)) {
        parsed.set(document.sourceId, result.success);
        const root = result.success.root;
        const name =
          root?.kind === "mapping"
            ? root.entries.find(({ key }) => key.text === "name" && key.tag === undefined)?.value
            : undefined;
        // Keep the bytes on either side of the value, including comments and line endings.
        if (name?.kind === "scalar" && name.anchor === undefined && name.tag === undefined) {
          digest = new Bun.CryptoHasher("sha256")
            .update(
              JSON.stringify([
                bom + content.slice(0, name.span.start.offset),
                content.slice(name.span.end.offset),
              ]),
            )
            .digest("hex");
        }
      }
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      // Invalid UTF-8 can only be matched byte-for-byte.
    }
    identity.update(JSON.stringify([document.sourceId, digest]));
  }
  return { parsed, identity: identity.digest("hex") };
}
