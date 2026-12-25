import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { PresentLandofileLayer } from "@lando/landofile/traversal-policy";
import { isPathWithin } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";

export const isMissingFile = (cause: unknown): boolean =>
  typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT";

export interface AppCommandCacheSource {
  /** The name this folder's data was claimed under, or null before the first claim. */
  readonly recordedDataName: string | null;
  readonly filePath: string;
  readonly stats: { readonly mtimeMs: number; readonly size: number };
  readonly landofileSources: ReadonlyArray<{ readonly relativePath: string; readonly bytes: Uint8Array }>;
  readonly includeLockfileBytes: Uint8Array | null;
}

const readOptionalFile = async (path: string): Promise<Uint8Array | null> => {
  try {
    return await readFile(path);
  } catch (cause) {
    if (isMissingFile(cause)) return null;
    throw cause;
  }
};

interface LocalIncludeSource {
  readonly relativePath: string;
  readonly bytes: Uint8Array | null;
}

export class LocalIncludeEscape extends Error {
  constructor(
    readonly path: string,
    source: string,
  ) {
    super(`Local include ${source} resolves outside the app root.`);
  }
}

const realpathIfPresent = async (path: string): Promise<string | undefined> => {
  try {
    return await realpath(path);
  } catch (cause) {
    if (isMissingFile(cause)) return undefined;
    throw cause;
  }
};

const localIncludePath = async (
  appRoot: string,
  source: string,
  allowOutsideRoot: boolean,
): Promise<{ readonly filePath: string; readonly relativePath: string } | undefined> => {
  const candidate = isAbsolute(source) ? source : resolve(appRoot, source);
  if (!isPathWithin(appRoot, candidate)) {
    if (!allowOutsideRoot || !isAbsolute(source)) return undefined;
    const realCandidate = await realpathIfPresent(candidate);
    return { filePath: realCandidate ?? candidate, relativePath: `external:${sha256Hex(candidate)}` };
  }
  const realRoot = await realpath(appRoot);
  const realCandidate = await realpathIfPresent(candidate);
  if (realCandidate === undefined)
    return { filePath: candidate, relativePath: relative(appRoot, candidate).split(sep).join("/") };
  if (!isPathWithin(realRoot, realCandidate)) {
    throw new LocalIncludeEscape(candidate, source);
  }
  return { filePath: realCandidate, relativePath: relative(realRoot, realCandidate).split(sep).join("/") };
};

const localIncludeSourcesFor = async (
  appRoot: string,
  paths: ReadonlyArray<string>,
  allowOutsideRoot: boolean,
): Promise<ReadonlyArray<LocalIncludeSource>> => {
  const sources: LocalIncludeSource[] = [];
  for (const source of [...new Set(paths)].sort()) {
    const includePath = await localIncludePath(appRoot, source, allowOutsideRoot);
    if (includePath === undefined) continue;
    sources.push({
      relativePath: includePath.relativePath,
      bytes: await readOptionalFile(includePath.filePath),
    });
  }
  return sources;
};

const sourceHashFor = (
  source: AppCommandCacheSource,
  localIncludes: ReadonlyArray<LocalIncludeSource>,
): string => {
  const hash = createHash("sha256");
  hash.update("landofiles\0");
  for (const layer of source.landofileSources) {
    hash.update(layer.relativePath);
    hash.update("\0");
    hash.update(layer.bytes);
    hash.update("\0");
  }
  hash.update("\0include-lock\0");
  if (source.includeLockfileBytes !== null) hash.update(source.includeLockfileBytes);
  hash.update("\0local-includes\0");
  for (const include of localIncludes) {
    hash.update(include.relativePath);
    hash.update("\0");
    if (include.bytes === null) hash.update("<missing>");
    else hash.update(include.bytes);
    hash.update("\0");
  }
  return hash.digest("hex");
};

export const readAppCommandCacheSource = async (
  filePath: string,
  layers: readonly PresentLandofileLayer[],
  recordedDataName: string | null,
): Promise<AppCommandCacheSource> => {
  const appRoot = dirname(filePath);
  const [stats, landofileSources, includeLockfileBytes] = await Promise.all([
    stat(filePath),
    Promise.all(
      layers.map(async (layer) => ({
        relativePath: relative(appRoot, layer.filePath).split(sep).join("/"),
        bytes: await readFile(layer.filePath),
      })),
    ),
    readOptionalFile(join(appRoot, ".lando.lock.yml")),
  ]);
  return { filePath, stats, landofileSources, includeLockfileBytes, recordedDataName };
};

export const sourceContentHash = async (
  source: AppCommandCacheSource,
  appName: string,
  localIncludePaths: ReadonlyArray<string>,
  allowOutsideRoot = false,
): Promise<string> => {
  // Planning uses the app's own name until its data is claimed, so claiming that same name on the
  // first start changes nothing these entries were compiled from.
  const dataName = source.recordedDataName ?? appName;
  const sourceHash = sourceHashFor(
    source,
    await localIncludeSourcesFor(dirname(source.filePath), localIncludePaths, allowOutsideRoot),
  );
  return sha256Hex(`${sourceHash}\0${dataName}`);
};
