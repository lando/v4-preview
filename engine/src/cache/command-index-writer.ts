import { readFile, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type LandofileProvenance, versionConstraintsFor } from "@lando/landofile/provenance";
import { hasSkippedUnsatisfiedVersionConstraint } from "@lando/landofile/version-constraint";
import { CacheError, type LandofileFormConflictError } from "@lando/sdk/errors";
import type { NamedLandofile } from "@lando/sdk/schema";
import { DateTime, Effect } from "effect";
import { CORE_VERSION } from "../version.ts";
import { writeFileAtomicViaRename } from "./atomic.ts";
import {
  type AppCommandIndexPayload,
  COMMAND_INDEX_SCHEMA_VERSION,
  type CommandIndexEntry,
  commandEnvironmentHash,
  decodeAppCommandIndex,
  deriveAppCommandEntriesFingerprint,
  encodeAppCommandIndex,
} from "./command-index.ts";
import { deriveAppCommandToolingFingerprint } from "./command-index-derive.ts";
import {
  commandIndexCacheError,
  localIncludePathsForLandofile,
  resolveAppCommandCacheSource,
} from "./command-index-observations.ts";
import {
  type CommandIndexScopeOptions,
  type ResolvedCommandIndexScope,
  resolveCommandIndexScope,
} from "./command-index-scope.ts";
import { type AppCommandCacheSource, isMissingFile, sourceContentHash } from "./command-index-source.ts";
import { commandScriptFingerprints } from "./command-script-freshness.ts";
import type { CommandScriptFingerprint } from "./command-script-observations.ts";
import { appCommandCachePath, appToolingCompilationCachePath } from "./paths.ts";
import type { ProjectFileFingerprint } from "./project-file-fingerprint.ts";

export { readCommandAppIdentity } from "./command-index-observations.ts";
export {
  type AppCommandCacheReadResult,
  type ReadAppCommandCacheOptions,
  readAppCommandCacheForCwdDetailed,
  readFreshAppCommandCacheForCwd,
} from "./command-index-reader.ts";
/**
 * Drop app tooling-compilation caches under `<userCacheRoot>/apps/tooling-*`.
 * Plugin-set changes (install/link/unlink/remove/trust) call this so the next
 * tooling path rebuilds against the current contribution set.
 */
export const invalidateAppToolingCaches = (options: {
  readonly cacheRoot: string;
}): Effect.Effect<void, never> =>
  Effect.tryPromise({
    try: async () => {
      const appsRoot = join(options.cacheRoot, "apps");
      const entries = await readdir(appsRoot, { withFileTypes: true }).catch((cause) => {
        if (isMissingFile(cause)) return [];
        throw cause;
      });
      await Promise.all(
        entries
          .filter((entry) => entry.isDirectory() && entry.name.startsWith("tooling-"))
          .map((entry) => rm(join(appsRoot, entry.name), { recursive: true, force: true })),
      );
    },
    catch: () => undefined,
  }).pipe(Effect.ignore);

export interface WriteAppCommandCacheOptions extends CommandIndexScopeOptions {
  readonly recordedDataName?: string | null;
  readonly landofile: NamedLandofile;
  readonly provenance?: LandofileProvenance | undefined;
  readonly entries: ReadonlyArray<CommandIndexEntry>;
  /** Plan service names when entries were compiled against the plan rather than only the Landofile. */
  readonly services?: readonly string[];
  readonly toolingCollisions?: AppCommandIndexPayload["toolingCollisions"];
  readonly cwd?: string;
  readonly now?: () => number;
  readonly sourceScripts?: readonly CommandScriptFingerprint[];
  readonly sourceProjectFiles?: readonly ProjectFileFingerprint[];
}

type ReadAppCommandCacheTaskOptions = WriteAppCommandCacheOptions &
  ResolvedCommandIndexScope & {
    readonly toolingFingerprint?: string;
    readonly entriesFingerprint?: string;
    readonly source?: AppCommandCacheSource;
  };

const serviceNamesFor = (options: WriteAppCommandCacheOptions): readonly string[] =>
  [...(options.services ?? Object.keys(options.landofile.services ?? {}))].sort();

const readAppCommandCacheTask = async (
  options: ReadAppCommandCacheTaskOptions,
): Promise<AppCommandIndexPayload | null> => {
  const source = options.source;
  if (source === undefined) return null;
  const { filePath, stats } = source;
  const cacheRoot = options.cacheRoot;
  const appName = options.landofile.name;
  const cachePath = appCommandCachePath(cacheRoot, appName, dirname(filePath));
  try {
    const payload = decodeAppCommandIndex(new Uint8Array(await readFile(cachePath)));
    if (payload === null) return null;
    if (payload.landoVersion !== CORE_VERSION) return null;
    if (JSON.stringify(payload.toolingCollisions) !== JSON.stringify(options.toolingCollisions)) return null;
    if (JSON.stringify(payload.services) !== JSON.stringify(serviceNamesFor(options))) return null;
    if (payload.sourceEnvironment.hash !== commandEnvironmentHash(payload.sourceEnvironment, options.env))
      return null;
    if (payload.sourceFile !== filePath) return null;
    const sourceLocalIncludePaths = localIncludePathsForLandofile(options.landofile, options.provenance);
    if (JSON.stringify(payload.sourceLocalIncludePaths) !== JSON.stringify(sourceLocalIncludePaths))
      return null;
    if (
      JSON.stringify(payload.sourceReferencedFiles) !==
      JSON.stringify(options.provenance?.referencedFiles ?? [])
    )
      return null;
    if (JSON.stringify(payload.sourceProjectFiles) !== JSON.stringify(options.sourceProjectFiles ?? []))
      return null;
    if (
      payload.sourceContentHash !==
      (await sourceContentHash(
        source,
        appName,
        sourceLocalIncludePaths,
        (options.provenance?.localIncludePaths ?? []).length > 0,
      ))
    )
      return null;
    if (payload.sourceMtimeMs !== stats.mtimeMs || payload.sourceSize !== stats.size) return null;
    if (
      payload.toolingFingerprint !==
      (options.toolingFingerprint ??
        deriveAppCommandToolingFingerprint(options.landofile, options.provenance))
    )
      return null;
    if (
      JSON.stringify(payload.versionConstraints) !==
      JSON.stringify(versionConstraintsFor(options.provenance, options.landofile, filePath))
    )
      return null;
    if (
      (payload.entriesFingerprint ?? deriveAppCommandEntriesFingerprint(payload.entries)) !==
      (options.entriesFingerprint ?? deriveAppCommandEntriesFingerprint(options.entries))
    )
      return null;
    return payload;
  } catch (cause) {
    if (isMissingFile(cause)) return null;
    throw cause;
  }
};

const writeAppCommandCacheTask = async (
  options: WriteAppCommandCacheOptions & ResolvedCommandIndexScope,
  source: AppCommandCacheSource,
): Promise<string | undefined> => {
  const { filePath, stats } = source;
  const cacheRoot = options.cacheRoot;
  const appName = options.landofile.name;
  const appRoot = dirname(filePath);
  const cachePath = appCommandCachePath(cacheRoot, appName, appRoot);
  const toolingCompilationCachePath = appToolingCompilationCachePath(cacheRoot, appRoot);
  const toolingFingerprint = deriveAppCommandToolingFingerprint(options.landofile, options.provenance);
  const dependencies =
    options.provenance === undefined
      ? { _tag: "Complete" as const }
      : options.provenance.environmentDependencies;
  const sourceEnvironment = { ...dependencies, hash: commandEnvironmentHash(dependencies, options.env) };
  const entriesFingerprint = deriveAppCommandEntriesFingerprint(options.entries);
  const aliasPolicy = options.landofile.commandAliases;
  const versionConstraints = versionConstraintsFor(options.provenance, options.landofile, filePath);
  if (hasSkippedUnsatisfiedVersionConstraint(versionConstraints, CORE_VERSION, options.env)) return undefined;
  const sourceLocalIncludePaths = localIncludePathsForLandofile(options.landofile, options.provenance);
  const sourceReferencedFiles = options.provenance?.referencedFiles ?? [];
  const sourceProjectFiles = options.sourceProjectFiles ?? [];
  const sourceScripts = options.sourceScripts ?? (await commandScriptFingerprints(appRoot));
  const contentHash = await sourceContentHash(
    source,
    appName,
    sourceLocalIncludePaths,
    (options.provenance?.localIncludePaths ?? []).length > 0,
  );
  const cached = await readAppCommandCacheTask({
    ...options,
    cacheRoot,
    toolingFingerprint,
    entriesFingerprint,
    source,
  });
  const payload: AppCommandIndexPayload = {
    schemaVersion: Number(COMMAND_INDEX_SCHEMA_VERSION),
    landoVersion: CORE_VERSION,
    appName,
    services: serviceNamesFor(options),
    ...(options.toolingCollisions === undefined ? {} : { toolingCollisions: options.toolingCollisions }),
    sourceFile: filePath,
    sourceEnvironment,
    sourceContentHash: contentHash,
    sourceLocalIncludePaths,
    sourceReferencedFiles,
    sourceProjectFiles,
    sourceScripts,
    sourceMtimeMs: stats.mtimeMs,
    sourceSize: stats.size,
    versionConstraints,
    toolingFingerprint,
    entriesFingerprint,
    ...(aliasPolicy === undefined ? {} : { aliasPolicy }),
    generatedAtMs: cached?.generatedAtMs ?? options.now?.() ?? DateTime.toEpochMillis(DateTime.nowUnsafe()),
    entries: cached?.entries ?? options.entries,
  };
  const bytes = encodeAppCommandIndex(payload);
  if (cached === null) await writeFileAtomicViaRename(cachePath, bytes);
  await writeFileAtomicViaRename(toolingCompilationCachePath, bytes);
  return cachePath;
};

export const readAppCommandCache = (
  options: WriteAppCommandCacheOptions,
): Effect.Effect<AppCommandIndexPayload | null, CacheError | LandofileFormConflictError> =>
  Effect.flatMap(resolveCommandIndexScope(options), (scoped) =>
    resolveAppCommandCacheSource(scoped.cwd, scoped.roots).pipe(
      Effect.flatMap((source) =>
        source === undefined
          ? Effect.succeed(null)
          : Effect.tryPromise({
              try: () => readAppCommandCacheTask({ ...scoped, source }),
              catch: (cause) =>
                new CacheError({
                  message: "Failed to read app-command cache.",
                  key: "app-command",
                  cause,
                  remediation: "Delete the Lando cache entry `app-command` and re-run the command.",
                }),
            }),
      ),
    ),
  );

export const writeAppCommandCacheStrict = (
  options: WriteAppCommandCacheOptions,
): Effect.Effect<string | undefined, CacheError | LandofileFormConflictError> =>
  Effect.flatMap(resolveCommandIndexScope(options), (scoped) =>
    resolveAppCommandCacheSource(scoped.cwd, scoped.roots).pipe(
      Effect.flatMap((source) =>
        source === undefined
          ? Effect.succeed(undefined)
          : Effect.tryPromise({
              try: () =>
                writeAppCommandCacheTask(
                  scoped,
                  options.recordedDataName === undefined
                    ? source
                    : { ...source, recordedDataName: options.recordedDataName },
                ),
              catch: (cause) =>
                commandIndexCacheError(
                  cause,
                  new CacheError({
                    message: "Failed to write app-command cache.",
                    key: "app-command",
                    cause,
                    remediation: "Delete the Lando cache entry `app-command` and re-run the command.",
                  }),
                ),
            }),
      ),
    ),
  );

export const writeAppCommandCache = (
  options: WriteAppCommandCacheOptions,
): Effect.Effect<string | undefined, never> =>
  writeAppCommandCacheStrict(options).pipe(Effect.catch(() => Effect.succeed(undefined)));
