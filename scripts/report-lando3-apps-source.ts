import type { Dirent } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type LegacyDocument, parseLandofile, parseLegacyLandofile } from "@lando/sdk/landofile";
import { type ConfigTranslateDocument, PortablePath } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import {
  CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES,
  readTranslateDocuments,
} from "../core/src/cli/commands/app-config-translate-read.ts";
import { resolveContainedSourcePath } from "../core/src/cli/commands/app-config-translate-sources.ts";
import { LANDO3_LAYER_BASENAMES, lando3SourceLayerOrder } from "../plugins/lando3/src/contract.ts";

const layers = new Map(LANDO3_LAYER_BASENAMES.map(([layer, stem]) => [`${stem}.yml`, layer]));
export const sourceRank = (file: string) => lando3SourceLayerOrder(layers.get(file) ?? "canonical");
const pruned = new Set([".git", ".hg", ".svn", "node_modules", "vendor", "tmp", ".tmp", ".cache"]);

export async function resolveScanRoots(inputs: readonly string[]): Promise<readonly string[]> {
  try {
    const roots = await Promise.all(inputs.map((input) => realpath(resolve(input))));
    const stats = await Promise.all(roots.map((root) => stat(root)));
    return stats.every((entry) => entry.isDirectory()) ? [...new Set(roots)] : [];
  } catch {
    return [];
  }
}

export interface AppFiles {
  readonly root: string;
  readonly paths: readonly PortablePath[];
  /** Only Lando 4 reads TypeScript Landofiles. The scan never runs them. */
  readonly hasTypeScript: boolean;
}

export async function* walkApps(roots: readonly string[], exclude: ReadonlySet<string>) {
  const visited = new Set<string>();
  async function* walk(root: string): AsyncGenerator<AppFiles | "unreadable-directory"> {
    if (visited.has(root)) return;
    visited.add(root);
    const entries: Dirent[] | undefined = await readdir(root, { withFileTypes: true }).catch(() => undefined);
    if (!entries) {
      yield "unreadable-directory";
      return;
    }
    const paths = entries.filter(({ name }) => layers.has(name)).map(({ name }) => PortablePath.make(name));
    const hasTypeScript = entries.some(
      ({ name }) => layers.has(name.replace(/\.ts$/u, ".yml")) && name.endsWith(".ts"),
    );
    if (paths.length)
      yield { root, paths: paths.sort((a, b) => sourceRank(a) - sourceRank(b)), hasTypeScript };
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory() && !pruned.has(entry.name) && !exclude.has(entry.name)) {
        yield* walk(join(root, entry.name));
      }
    }
  }
  for (const root of roots) yield* walk(root);
}

type LayerFailure = "unreadable-layer" | "oversized-layer" | "unsafe-layer";

export async function readAppDocuments(app: AppFiles) {
  const documents: ConfigTranslateDocument[] = [];
  const failures = new Set<LayerFailure>();
  for (const path of app.paths) {
    const resolved = await Effect.runPromise(resolveContainedSourcePath(app.root, path).pipe(Effect.result));
    if (Result.isFailure(resolved)) {
      // The containment resolver attaches a cause only for filesystem failures.
      failures.add(resolved.failure.cause === undefined ? "unsafe-layer" : "unreadable-layer");
      continue;
    }
    const info = await stat(resolved.success).catch(() => undefined);
    if (!info?.isFile() || info.size > CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES) {
      failures.add(info?.isFile() ? "oversized-layer" : "unreadable-layer");
      continue;
    }
    const read = await Effect.runPromise(
      readTranslateDocuments(app.root, [path], { explicit: [path], composer: "default" }).pipe(Effect.result),
    );
    if (Result.isFailure(read)) {
      failures.add(
        read.failure.message ===
          `Translation source ${path} exceeds ${CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES} bytes.`
          ? "oversized-layer"
          : read.failure.cause === undefined
            ? "unsafe-layer"
            : "unreadable-layer",
      );
    } else documents.push(...read.success.documents);
  }
  return failures.size
    ? { kind: "unreadable" as const, reasons: [...failures].sort() }
    : { kind: "read" as const, documents };
}

export function snapshot(documents: readonly ConfigTranslateDocument[], cwd: string) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const identity = new Bun.CryptoHasher("sha256");
  const parsed = new Map<string, LegacyDocument>();
  let unparseable = false;
  for (const document of documents) {
    const file = document.sourceId;
    let bytesOutsideName = [document.contentDigest];
    let raw: string | undefined;
    try {
      raw = decoder.decode(document.bytes);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      // Match the parsers' replacement decoding, but only fold these bytes byte-for-byte.
    }
    const bom = raw?.startsWith("\uFEFF") ? "\uFEFF" : "";
    const content = raw?.slice(bom.length) ?? new TextDecoder().decode(document.bytes);
    const result = Effect.runSync(
      parseLegacyLandofile({ mode: "legacy", file, content }).pipe(Effect.result),
    );
    if (Result.isSuccess(result)) {
      parsed.set(file, result.success);
      if (raw !== undefined) {
        const root = result.success.root;
        const name =
          root?.kind === "mapping"
            ? root.entries.find(({ key }) => key.text === "name" && key.tag === undefined)?.value
            : undefined;
        // Keep the bytes on either side of the value, including comments and line endings.
        if (name?.kind === "scalar" && name.anchor === undefined && name.tag === undefined) {
          bytesOutsideName = [
            bom + content.slice(0, name.span.start.offset),
            content.slice(name.span.end.offset),
          ];
        }
      }
    } else if (!unparseable) {
      unparseable = Result.isFailure(
        Effect.runSync(parseLandofile({ file, content, cwd }).pipe(Effect.result)),
      );
    }
    identity.update(JSON.stringify([file, ...bytesOutsideName]));
  }
  const digest = identity.digest("hex");
  return unparseable
    ? ({ kind: "unparseable", identity: digest, reasons: ["unparseable-layer"] } as const)
    : ({ kind: "parsed", identity: digest, parsed } as const);
}
