import {
  type ReadAppCommandCacheOptions,
  readAppCommandCacheForCwdDetailed,
} from "@lando/engine/cache/command-index-writer";
import { withConfigRootResolution } from "@lando/engine/config/roots";
import { makeAppDiscoveryResolver } from "@lando/landofile/traversal-policy";
import { type ColdConfigSnapshot, type LandoRoots, resolveLandoRoots } from "@lando/paths";
import type { CacheError, ConfigError, LandofileFormConflictError } from "@lando/sdk/errors";
import { Effect, Result } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import type { CliAppCommandCacheReadResult } from "./tooling-cache-status";

export interface ReadCliAppCommandCacheOptions extends ReadAppCommandCacheOptions {
  /** Rebuild a missing, stale, or invalid index once through the `app:cache:refresh` operation. */
  readonly rebuild?: boolean;
  /** Announce a slow rebuild on stderr; protocol-stdout hosts such as MCP turn it off. */
  readonly rebuildNotice?: boolean;
}

/**
 * The roots of this invocation's command index. Outside any app there is no index to read, so uncertain
 * roots resolve to `undefined` there instead of failing help; inside an app they fail with the ConfigError.
 */
export const commandIndexRoots = Effect.fnUntraced(function* (
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  config?: ColdConfigSnapshot,
): Effect.fn.Return<LandoRoots | undefined, ConfigError> {
  const resolved = yield* Effect.result(
    withConfigRootResolution(() => config?.roots() ?? resolveLandoRoots({ env })),
  );
  if (Result.isSuccess(resolved)) return resolved.success;
  // Discovery normally skips Lando-managed directories, which needs the roots; skipping nothing is the safe side.
  const discovery = makeAppDiscoveryResolver({
    exists: (path) => Bun.file(path).exists(),
    excluded: () => false,
  });
  const app = yield* Effect.promise(() => discovery.resolve(cwd));
  return app.kind === "found" ? yield* Effect.fail(resolved.failure) : undefined;
});

/** Fresh reads stay cache-only; only a non-fresh index of a resolved app loads the rebuild path. */
export const readCliAppCommandCache = Effect.fnUntraced(function* (
  options: ReadCliAppCommandCacheOptions = {},
): Effect.fn.Return<CliAppCommandCacheReadResult, CacheError | ConfigError | LandofileFormConflictError> {
  const invocation = yield* CliInvocation;
  const cwd = options.cwd ?? invocation.cwd;
  const env = options.env ?? invocation.env;
  const roots =
    options.roots ??
    (yield* commandIndexRoots(cwd, env, options.env === undefined ? invocation.coldConfig : undefined));
  if (roots === undefined) return { status: "missing" };
  const scoped = {
    ...options,
    cwd,
    env,
    cacheRoot: options.cacheRoot ?? roots.userCacheRoot,
    roots,
  };
  const receipt = yield* readAppCommandCacheForCwdDetailed(scoped);
  if (receipt.status === "fresh" || receipt.sourcePath === undefined || options.rebuild === false)
    return receipt;
  const { rebuildToolingCache } = yield* Effect.promise(() => import("./tooling-cache-rebuild"));
  return yield* rebuildToolingCache({ ...receipt, sourcePath: receipt.sourcePath }, scoped);
});
