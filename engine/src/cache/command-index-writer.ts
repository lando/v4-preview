import { readFile, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type LandofileProvenance, versionConstraintsFor } from "@lando/landofile/provenance";
import { hasSkippedUnsatisfiedVersionConstraint } from "@lando/landofile/version-constraint";
import { CacheError, type LandofileFormConflictError } from "@lando/sdk/errors";
import type { LandofileShape } from "@lando/sdk/schema";
import { DateTime, Effect } from "effect";
import { HostExecutionDefaults } from "../services/host-execution-context.ts";
import { CORE_VERSION } from "../version.ts";
import { writeFileAtomicViaRename } from "./atomic.ts";
import {
  type AppCommandIndexPayload,
  COMMAND_INDEX_SCHEMA_VERSION,
  type CommandIndexEntry,
  commandEnvironmentHash,
  decodeAppCommandIndex,
  deriveAppCommandEntriesFingerprint,
  deriveAppCommandToolingFingerprint,
  encodeAppCommandIndex,
  normalizeAppCommandAliasPolicy,
} from "./command-index.ts";
import {
  type AppCommandCacheSource,
  isMissingFile,
  localIncludePathsForLandofile,
  resolveAppCommandCacheSource,
  sourceContentHash,
} from "./command-index-source.ts";
import { type CommandScriptFingerprint, commandScriptFingerprints } from "./command-script-freshness.ts";
import { appCommandCachePath, appToolingCompilationCachePath, resolveUserCacheRoot } from "./paths.ts";
import type { ProjectFileFingerprint } from "./project-file-fingerprint.ts";

export {
  type AppCommandCacheReadResult,
  type ReadAppCommandCacheOptions,
  readAppCommandCacheForCwdDetailed,
  readFreshAppCommandCacheForCwd,
} from "./command-index-reader.ts";
export { readDataIdentityFingerprint } from "./command-index-source.ts";
/**
 * Drop app tooling-compilation caches under `<userCacheRoot>/apps/tooling-*`.
 * Plugin-set changes (install/link/unlink/remove/trust) call this so the next
 * tooling path rebuilds against the current contribution set.
 */
export const invalidateAppToolingCaches = (
  options: { readonly cacheRoot?: string } = {},
): Effect.Effect<void, never> =>
  Effect.tryPromise({
    try: async () => {
      const cacheRoot = options.cacheRoot ?? resolveUserCacheRoot();
      const appsRoot = join(cacheRoot, "apps");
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

export interface WriteAppCommandCacheOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly dataIdentityFingerprint?: string;
  readonly landofile: LandofileShape;
  readonly provenance?: LandofileProvenance | undefined;
  readonly entries: ReadonlyArray<CommandIndexEntry>;
  readonly cwd?: string;
  readonly cacheRoot?: string;
  readonly now?: () => number;
  readonly sourceScripts?: readonly CommandScriptFingerprint[];
  readonly sourceProjectFiles?: readonly ProjectFileFingerprint[];
}

interface ReadAppCommandCacheTaskOptions extends WriteAppCommandCacheOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly toolingFingerprint?: string;
  readonly entriesFingerprint?: string;
  readonly source?: AppCommandCacheSource;
}

const readAppCommandCacheTask = async (
  options: ReadAppCommandCacheTaskOptions,
): Promise<AppCommandIndexPayload | null> => {
  const source = options.source;
  if (source === undefined) return null;
  const { filePath, stats } = source;
  const cacheRoot = options.cacheRoot ?? resolveUserCacheRoot(options.env);
  const appName = options.landofile.name ?? "unnamed";
  const cachePath = appCommandCachePath(cacheRoot, appName, dirname(filePath));
  try {
    const payload = decodeAppCommandIndex(new Uint8Array(await readFile(cachePath)));
    if (payload === null) return null;
    if (payload.landoVersion !== CORE_VERSION) return null;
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
  options: WriteAppCommandCacheOptions & { readonly env: Readonly<Record<string, string | undefined>> },
  source: AppCommandCacheSource,
): Promise<string | undefined> => {
  const { filePath, stats } = source;
  const cacheRoot = options.cacheRoot ?? resolveUserCacheRoot(options.env);
  const appName = options.landofile.name ?? "unnamed";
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
  const aliasPolicy = normalizeAppCommandAliasPolicy(options.landofile);
  const versionConstraints = versionConstraintsFor(options.provenance, options.landofile, filePath);
  if (hasSkippedUnsatisfiedVersionConstraint(versionConstraints, CORE_VERSION, options.env)) return undefined;
  const sourceLocalIncludePaths = localIncludePathsForLandofile(options.landofile, options.provenance);
  const sourceReferencedFiles = options.provenance?.referencedFiles ?? [];
  const sourceProjectFiles = options.sourceProjectFiles ?? [];
  const sourceScripts = options.sourceScripts ?? (await commandScriptFingerprints(appRoot));
  const contentHash = await sourceContentHash(
    source,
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
  if (cached !== null) {
    const payload: AppCommandIndexPayload = {
      ...cached,
      sourceEnvironment,
      sourceFile: filePath,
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
    };
    await writeFileAtomicViaRename(toolingCompilationCachePath, encodeAppCommandIndex(payload));
    return cachePath;
  }
  const payload: AppCommandIndexPayload = {
    schemaVersion: Number(COMMAND_INDEX_SCHEMA_VERSION),
    landoVersion: CORE_VERSION,
    appName,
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
    generatedAtMs: options.now === undefined ? DateTime.toEpochMillis(DateTime.nowUnsafe()) : options.now(),
    entries: options.entries,
  };
  await writeFileAtomicViaRename(cachePath, encodeAppCommandIndex(payload));
  await writeFileAtomicViaRename(toolingCompilationCachePath, encodeAppCommandIndex(payload));
  return cachePath;
};

export const readAppCommandCache = (
  options: WriteAppCommandCacheOptions,
): Effect.Effect<AppCommandIndexPayload | null, CacheError | LandofileFormConflictError> =>
  Effect.flatMap(HostExecutionDefaults, (host) => {
    const scoped = { ...options, env: options.env ?? host?.env ?? { ...process.env } };
    return resolveAppCommandCacheSource(scoped.cwd).pipe(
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
    );
  });

export const writeAppCommandCacheStrict = (
  options: WriteAppCommandCacheOptions,
): Effect.Effect<string | undefined, CacheError | LandofileFormConflictError> =>
  Effect.flatMap(HostExecutionDefaults, (host) => {
    const scoped = { ...options, env: options.env ?? host?.env ?? { ...process.env } };
    return resolveAppCommandCacheSource(scoped.cwd).pipe(
      Effect.flatMap((source) =>
        source === undefined
          ? Effect.succeed(undefined)
          : Effect.tryPromise({
              try: () =>
                writeAppCommandCacheTask(
                  scoped,
                  options.dataIdentityFingerprint === undefined
                    ? source
                    : { ...source, dataIdentityFingerprint: options.dataIdentityFingerprint },
                ),
              catch: (cause) =>
                cause instanceof CacheError
                  ? cause
                  : new CacheError({
                      message: "Failed to write app-command cache.",
                      key: "app-command",
                      cause,
                      remediation: "Delete the Lando cache entry `app-command` and re-run the command.",
                    }),
            }),
      ),
    );
  });

export const writeAppCommandCache = (
  options: WriteAppCommandCacheOptions,
): Effect.Effect<string | undefined, never> =>
  writeAppCommandCacheStrict(options).pipe(Effect.catch(() => Effect.succeed(undefined)));
