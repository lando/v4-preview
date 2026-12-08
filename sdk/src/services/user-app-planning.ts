import { Effect, Option, Predicate } from "effect";
import type { ProviderUnavailableError } from "../errors/index.ts";
import type { LoadScopedLandofile, ProviderCapabilities } from "../schema/index.ts";
import { PathsService } from "./paths.ts";
import { AppPlanner } from "./planner.ts";
import { PluginRegistry } from "./plugins.ts";
import { RuntimeProviderRegistry } from "./provider.ts";

/**
 * Capabilities a user app plans against. `declared` is the named provider's offline declaration,
 * used only because that provider could not be reached; `unavailable` is why.
 */
export type UserAppCapabilities =
  | { readonly source: "live"; readonly capabilities: ProviderCapabilities }
  | {
      readonly source: "declared";
      readonly capabilities: ProviderCapabilities;
      readonly unavailable: ProviderUnavailableError;
    };

/**
 * Capabilities of the provider a user app plans against. An app that names no provider reads the
 * registry's active provider, the host provider. An app that names one asks that provider live and
 * never reads the host provider; when it cannot be reached, its offline declaration for this host
 * stands in. Without a declaration, or without the plugin registry or host paths to read one, the
 * unavailability is the failure.
 */
export const userAppCapabilities = Effect.fn("UserAppPlanning.capabilities")(function* (
  landofile: Pick<LoadScopedLandofile, "document">,
) {
  const registry = yield* RuntimeProviderRegistry;
  const named = landofile.document.provider;
  if (named === undefined)
    return { source: "live", capabilities: yield* registry.capabilities } satisfies UserAppCapabilities;
  const plugins = yield* Effect.serviceOption(PluginRegistry);
  const paths = yield* Effect.serviceOption(PathsService);
  return yield* registry.select(named).pipe(
    Effect.map((provider): UserAppCapabilities => ({ source: "live", capabilities: provider.capabilities })),
    Effect.catchTag("ProviderUnavailableError", (unavailable) => {
      const declared =
        Option.isSome(plugins) && Option.isSome(paths)
          ? plugins.value.declaredProviderCapabilities?.(named, paths.value.platform)
          : undefined;
      return declared === undefined
        ? Effect.fail(unavailable)
        : Effect.succeed<UserAppCapabilities>({ source: "declared", capabilities: declared, unavailable });
    }),
  );
});

/**
 * A declaration is a lower bound, so a capability it refuses while the named provider is unreachable
 * reports that unavailability instead of the refusal.
 */
export const refusalAsUnavailable =
  (selected: UserAppCapabilities) =>
  <A, E, R>(plan: Effect.Effect<A, E, R>): Effect.Effect<A, E | ProviderUnavailableError, R> =>
    selected.source === "live"
      ? plan
      : plan.pipe(
          Effect.catchIf(
            (error: E) =>
              Predicate.isTagged(error, "CapabilityError") ||
              Predicate.isTagged(error, "PublicationUnsupportedError"),
            () => Effect.fail(selected.unavailable),
          ),
        );

/** Plans a user app against {@link userAppCapabilities}. */
export const planUserApp = Effect.fn("UserAppPlanning.plan")(function* (
  landofile: LoadScopedLandofile,
  options?: Parameters<AppPlanner["Service"]["plan"]>[2],
) {
  const planner = yield* AppPlanner;
  const selected = yield* userAppCapabilities(landofile);
  return yield* planner.plan(landofile, selected.capabilities, options).pipe(refusalAsUnavailable(selected));
});
