import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { landofileSourceDigest, sameSourceDigest } from "@lando/landofile/source-file";
import {
  evaluateVersionConstraints,
  isVersionConstraintEntryArray,
  isVersionConstraintSkipped,
} from "@lando/landofile/version-constraint";
import {
  CacheError,
  type LandofileFormConflictError,
  type ToolingCommandUnavailableError,
} from "@lando/sdk/errors";
import { Effect } from "effect";
import { CORE_VERSION } from "../version.ts";
import {
  type AppCommandIndexPayload,
  commandEnvironmentHash,
  decodeAppCommandIndex,
} from "./command-index.ts";
import {
  type CommandIndexScopeOptions,
  type ResolvedCommandIndexScope,
  resolveCommandIndexScope,
} from "./command-index-scope.ts";
import {
  type AppCommandCacheSource,
  isMissingFile,
  resolveAppCommandCacheSource,
  sourceContentHash,
} from "./command-index-source.ts";
import { commandProjectFilesFresh } from "./command-project-file-freshness.ts";
import { commandScriptsFresh } from "./command-script-freshness.ts";
import { appToolingCompilationCachePath } from "./paths.ts";

export type AppCommandCacheReadResult =
  | { readonly status: "fresh"; readonly payload: AppCommandIndexPayload }
  | { readonly status: "missing"; readonly sourcePath?: string }
  | { readonly status: "invalid"; readonly sourcePath: string }
  | {
      readonly status: "stale";
      readonly staleReason: NonNullable<ToolingCommandUnavailableError["staleReason"]>;
      readonly sourcePath: string;
      /** The app policy the stale index recorded: the last one Lando knows when the Landofile won't load. */
      readonly aliasPolicy?: AppCommandIndexPayload["aliasPolicy"];
    };

export interface ReadAppCommandCacheOptions extends CommandIndexScopeOptions {
  readonly cwd?: string;
  readonly includeScriptInventory?: boolean;
}

const readDetailed = async (
  options: ReadAppCommandCacheOptions & ResolvedCommandIndexScope,
  source: AppCommandCacheSource,
): Promise<AppCommandCacheReadResult> => {
  const appRoot = dirname(source.filePath);
  const sourcePath = source.filePath;
  const cachePath = appToolingCompilationCachePath(options.cacheRoot, appRoot);
  let bytes: Uint8Array;
  try {
    bytes = await readFile(cachePath);
  } catch (cause) {
    if (isMissingFile(cause)) return { status: "missing", sourcePath };
    throw cause;
  }
  const payload = decodeAppCommandIndex(bytes);
  if (payload === null) return { status: "invalid", sourcePath };
  const stale = (
    staleReason: Extract<AppCommandCacheReadResult, { readonly status: "stale" }>["staleReason"],
  ) =>
    ({
      status: "stale",
      staleReason,
      sourcePath,
      ...(payload.aliasPolicy === undefined ? {} : { aliasPolicy: payload.aliasPolicy }),
    }) as const;
  if (payload.landoVersion !== CORE_VERSION) return stale("lando-version");
  if (payload.sourceEnvironment.hash !== commandEnvironmentHash(payload.sourceEnvironment, options.env))
    return stale("environment");
  if (payload.sourceFile !== sourcePath || !Array.isArray(payload.sourceLocalIncludePaths))
    return stale("source");
  if (
    payload.sourceProjectFiles.length > 0 &&
    !(await commandProjectFilesFresh(appRoot, payload.sourceProjectFiles))
  )
    return stale("referenced-file");
  if (!Array.isArray(payload.sourceReferencedFiles)) return stale("referenced-file");
  for (const file of payload.sourceReferencedFiles) {
    let referenced: Uint8Array;
    try {
      referenced = await readFile(file.absolutePath);
    } catch (cause) {
      if (isMissingFile(cause)) return stale("referenced-file");
      throw cause;
    }
    if (
      referenced.byteLength !== file.size ||
      !sameSourceDigest(landofileSourceDigest(referenced), file.sha256)
    )
      return stale("referenced-file");
  }
  if (!(await commandScriptsFresh(appRoot, payload.sourceScripts, options.includeScriptInventory)))
    return stale(options.includeScriptInventory ? "script-inventory" : "script-metadata");
  if (
    payload.sourceContentHash !== (await sourceContentHash(source, payload.sourceLocalIncludePaths, true)) ||
    payload.sourceMtimeMs !== source.stats.mtimeMs ||
    payload.sourceSize !== source.stats.size
  )
    return stale("source");
  if (!isVersionConstraintEntryArray(payload.versionConstraints)) return stale("version-constraint");
  const evaluation = evaluateVersionConstraints(payload.versionConstraints, CORE_VERSION);
  if (
    evaluation.invalid.length > 0 ||
    (evaluation.unsatisfied.length > 0 && !isVersionConstraintSkipped(options.env))
  )
    return stale("version-constraint");
  return { status: "fresh", payload };
};

export const readAppCommandCacheForCwdDetailed = (
  options: ReadAppCommandCacheOptions = {},
): Effect.Effect<AppCommandCacheReadResult, CacheError | LandofileFormConflictError> =>
  Effect.flatMap(resolveCommandIndexScope(options), (scoped) =>
    resolveAppCommandCacheSource(scoped.cwd, scoped.roots).pipe(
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
    ),
  );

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
