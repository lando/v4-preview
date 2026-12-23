import type { Dirent } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isPlainRecord, parseLegacyLandofile } from "@lando/sdk/landofile";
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

const covers = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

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
    if (!ordered.some((other) => covers(other, root))) ordered.push(root);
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
  for (const entry of entries) {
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
    try {
      const info = await stat(resolved.success);
      if (!info.isFile()) {
        skip("unsafe-layer");
        continue;
      }
      if (info.size > CONFIG_TRANSLATE_MAX_DOCUMENT_BYTES) {
        skip("oversized-layer");
        continue;
      }
    } catch {
      skip("unreadable-layer");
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

export function namesRecipe(document: ConfigTranslateDocument): boolean {
  const parsed = Effect.runSync(
    parseLegacyLandofile({
      mode: "legacy",
      file: document.sourceId,
      content: new TextDecoder().decode(document.bytes),
    }).pipe(Effect.result),
  );
  return (
    Result.isSuccess(parsed) &&
    isPlainRecord(parsed.success.value) &&
    typeof parsed.success.value.recipe === "string"
  );
}
