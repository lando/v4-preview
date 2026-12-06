import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  evaluateVersionConstraints,
  isVersionConstraintEntryArray,
  isVersionConstraintSkipped,
} from "@lando/landofile/version-constraint";
import { sha256Hex } from "@lando/sdk/digest";
import {
  CacheError,
  type LandofileFormConflictError,
  type ToolingCommandUnavailableError,
} from "@lando/sdk/errors";
import type { LandoRoots } from "@lando/sdk/services";
import { Effect } from "effect";
import { HostExecutionDefaults } from "../services/host-execution-context.ts";
import { CORE_VERSION } from "../version.ts";
import {
  type AppCommandIndexPayload,
  commandEnvironmentHash,
  decodeAppCommandIndex,
} from "./command-index.ts";
import {
  type AppCommandCacheSource,
  isMissingFile,
  resolveAppCommandCacheSource,
  sourceContentHash,
} from "./command-index-source.ts";
import { commandProjectFilesFresh } from "./command-project-file-freshness.ts";
import { commandScriptsFresh } from "./command-script-freshness.ts";
import { appToolingCompilationCachePath, resolveUserCacheRoot } from "./paths.ts";

export type AppCommandCacheReadResult =
  | { readonly status: "fresh"; readonly payload: AppCommandIndexPayload }
  | { readonly status: "missing"; readonly sourcePath?: string }
  | { readonly status: "invalid"; readonly sourcePath: string }
  | {
      readonly status: "stale";
      readonly staleReason: NonNullable<ToolingCommandUnavailableError["staleReason"]>;
      readonly sourcePath: string;
    };

export interface ReadAppCommandCacheOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly cacheRoot?: string;
  /** The invocation's roots; the folder's data identity is read under them when no StateStore is provided. */
  readonly roots?: LandoRoots;
  readonly includeScriptInventory?: boolean;
}

const readDetailed = async (
  options: ReadAppCommandCacheOptions & { readonly env: Readonly<Record<string, string | undefined>> },
  source: AppCommandCacheSource,
): Promise<AppCommandCacheReadResult> => {
  const appRoot = dirname(source.filePath);
  const sourcePath = source.filePath;
  const cachePath = appToolingCompilationCachePath(
    options.cacheRoot ?? resolveUserCacheRoot(options.env),
    appRoot,
  );
  let bytes: Uint8Array;
  try {
    bytes = await readFile(cachePath);
  } catch (cause) {
    if (isMissingFile(cause)) return { status: "missing", sourcePath };
    throw cause;
  }
  const payload = decodeAppCommandIndex(bytes);
  if (payload === null) return { status: "invalid", sourcePath };
  if (payload.landoVersion !== CORE_VERSION)
    return { status: "stale", staleReason: "lando-version", sourcePath };
  if (payload.sourceEnvironment.hash !== commandEnvironmentHash(payload.sourceEnvironment, options.env))
    return { status: "stale", staleReason: "environment", sourcePath };
  if (payload.sourceFile !== sourcePath || !Array.isArray(payload.sourceLocalIncludePaths))
    return { status: "stale", staleReason: "source", sourcePath };
  if (
    payload.sourceProjectFiles.length > 0 &&
    !(await commandProjectFilesFresh(appRoot, payload.sourceProjectFiles))
  )
    return { status: "stale", staleReason: "referenced-file", sourcePath };
  if (!Array.isArray(payload.sourceReferencedFiles))
    return { status: "stale", staleReason: "referenced-file", sourcePath };
  for (const file of payload.sourceReferencedFiles) {
    let referenced: Uint8Array;
    try {
      referenced = await readFile(file.absolutePath);
    } catch (cause) {
      if (isMissingFile(cause)) return { status: "stale", staleReason: "referenced-file", sourcePath };
      throw cause;
    }
    if (referenced.byteLength !== file.size || sha256Hex(referenced) !== file.sha256)
      return { status: "stale", staleReason: "referenced-file", sourcePath };
  }
  if (!(await commandScriptsFresh(appRoot, payload.sourceScripts, options.includeScriptInventory)))
    return {
      status: "stale",
      staleReason: options.includeScriptInventory ? "script-inventory" : "script-metadata",
      sourcePath,
    };
  if (
    payload.sourceContentHash !== (await sourceContentHash(source, payload.sourceLocalIncludePaths, true)) ||
    payload.sourceMtimeMs !== source.stats.mtimeMs ||
    payload.sourceSize !== source.stats.size
  )
    return { status: "stale", staleReason: "source", sourcePath };
  if (!isVersionConstraintEntryArray(payload.versionConstraints))
    return { status: "stale", staleReason: "version-constraint", sourcePath };
  const evaluation = evaluateVersionConstraints(payload.versionConstraints, CORE_VERSION);
  if (
    evaluation.invalid.length > 0 ||
    (evaluation.unsatisfied.length > 0 && !isVersionConstraintSkipped(options.env))
  )
    return { status: "stale", staleReason: "version-constraint", sourcePath };
  return { status: "fresh", payload };
};

export const readAppCommandCacheForCwdDetailed = (
  options: ReadAppCommandCacheOptions = {},
): Effect.Effect<AppCommandCacheReadResult, CacheError | LandofileFormConflictError> =>
  Effect.flatMap(HostExecutionDefaults, (host) => {
    const scoped = { ...options, env: options.env ?? host?.env ?? { ...process.env } };
    return resolveAppCommandCacheSource(scoped.cwd, scoped.roots).pipe(
      Effect.flatMap((source) =>
        source === undefined
          ? Effect.succeed<AppCommandCacheReadResult>({ status: "missing" })
          : Effect.tryPromise({
              try: () => readDetailed(scoped, source),
              catch: (cause) =>
                cause instanceof CacheError
                  ? cause
                  : new CacheError({
                      message: "Failed to read app-command metadata.",
                      key: "app-command",
                      cause,
                      remediation: "Check that the app sources and Lando cache are readable, then retry.",
                    }),
            }),
      ),
    );
  });

export const readFreshAppCommandCacheForCwd = (
  options: ReadAppCommandCacheOptions = {},
): Effect.Effect<AppCommandIndexPayload | null, CacheError | LandofileFormConflictError> =>
  readAppCommandCacheForCwdDetailed(options).pipe(
    Effect.map((result) => {
      switch (result.status) {
        case "fresh":
          return result.payload;
        case "missing":
        case "stale":
        case "invalid":
          return null;
        default:
          return result satisfies never;
      }
    }),
  );
