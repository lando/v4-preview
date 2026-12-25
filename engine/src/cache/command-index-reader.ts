import { dirname } from "node:path";
import {
  CacheError,
  type LandofileFormConflictError,
  type ToolingCommandUnavailableError,
} from "@lando/sdk/errors";
import { Effect } from "effect";
import type { AppCommandIndexPayload } from "./command-index.ts";
import { readIndexedCommands, verifyAppCommandIndex } from "./command-index-freshness.ts";
import { commandIndexCacheError, resolveAppCommandCacheSource } from "./command-index-observations.ts";
import {
  type CommandIndexScopeOptions,
  type ResolvedCommandIndexScope,
  resolveCommandIndexScope,
} from "./command-index-scope.ts";
import type { AppCommandCacheSource } from "./command-index-source.ts";
import { dispatchScriptFreshness } from "./command-script-freshness.ts";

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
  const sourcePath = source.filePath;
  const indexed = await readIndexedCommands(options.cacheRoot, dirname(sourcePath));
  if (indexed.status !== "decoded") return { status: indexed.status, sourcePath };
  const { payload } = indexed;
  const result = await verifyAppCommandIndex({
    payload,
    source,
    env: options.env,
    scripts: dispatchScriptFreshness(options.includeScriptInventory),
  });
  return result.status === "fresh"
    ? result
    : {
        ...result,
        sourcePath,
        ...(payload.aliasPolicy === undefined ? {} : { aliasPolicy: payload.aliasPolicy }),
      };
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
                commandIndexCacheError(
                  cause,
                  new CacheError({
                    message: "Failed to read app-command metadata.",
                    key: "app-command",
                    cause,
                    remediation: "Check that the app sources and Lando cache are readable, then retry.",
                  }),
                ),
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
