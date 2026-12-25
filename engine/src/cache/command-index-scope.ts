import { resolveLandoRoots } from "@lando/paths";
import { type LandoRoots, PathsService } from "@lando/sdk/services";
import { Effect } from "effect";
import { HostExecutionDefaults } from "../services/host-execution-context.ts";

export interface CommandIndexScopeOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cacheRoot?: string;
  readonly roots?: LandoRoots;
}

export interface ResolvedCommandIndexScope {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly roots: LandoRoots;
  readonly cacheRoot: string;
}

export const resolveCommandIndexScope = Effect.fnUntraced(function* <
  Options extends CommandIndexScopeOptions,
>(options: Options) {
  const host = yield* HostExecutionDefaults;
  const paths = yield* Effect.serviceOption(PathsService);
  const env = options.env ?? host?.env ?? { ...process.env };
  const roots = options.roots ?? (paths._tag === "Some" ? paths.value.roots : resolveLandoRoots({ env }));
  return { ...options, env, roots, cacheRoot: options.cacheRoot ?? roots.userCacheRoot };
});
