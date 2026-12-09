import {
  type CapabilityError,
  ProviderConfigError,
  type ProviderUnavailableError,
  type PublicationUnsupportedError,
} from "@lando/sdk/errors";
import type { HostPlatform, ProviderCapabilities, ProviderId } from "@lando/sdk/schema";
import {
  PathsService,
  type PlanCapabilitySource,
  PluginRegistry,
  type ProviderPlacement,
  type ProviderSelectionError,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { type Context, Effect, Option, Predicate, Ref, absurd } from "effect";

/** A provider's offline capability declaration for this host, when it contributes one. */
export type DeclaredCapabilities = (provider: ProviderId) => ProviderCapabilities | undefined;

/** Where capabilities come from: the provider registry live, and the plugins' offline declarations. */
export interface CapabilityLookup {
  readonly registry: Context.Service.Shape<typeof RuntimeProviderRegistry>;
  readonly declared: DeclaredCapabilities;
}

/** The placement for the provider planning determined, resolved once per plan. */
export type PlacementFor<E> = (provider: ProviderId) => Effect.Effect<ProviderPlacement, E>;

/** What a capability refusal means for the placement it was planned against. */
type RefusalPolicy =
  /** The provider's own answer, or the caller's: the refusal stands. */
  | { readonly _tag: "Final" }
  /** A declaration standing in for an unreachable provider: report the unavailability. */
  | { readonly _tag: "Unreachable"; readonly unavailable: ProviderUnavailableError }
  /** A declaration read first: ask the provider, which may have what the declaration withholds. */
  | { readonly _tag: "AskLive" };

interface ResolvedPlacement {
  readonly placement: ProviderPlacement;
  readonly refusal: RefusalPolicy;
}

const FINAL: RefusalPolicy = { _tag: "Final" };

export const declaredCapabilitiesFrom =
  (
    plugins: Pick<Context.Service.Shape<typeof PluginRegistry>, "declaredProviderCapabilities"> | undefined,
    platform: HostPlatform,
  ): DeclaredCapabilities =>
  (provider) =>
    plugins?.declaredProviderCapabilities?.(provider, platform);

const liveCapabilities = (lookup: CapabilityLookup, provider: ProviderId) =>
  lookup.registry
    .select(provider)
    .pipe(Effect.map((selected): ProviderPlacement => ({ provider, capabilities: selected.capabilities })));

const resolvePlacement = Effect.fn("AppPlanner.capabilities")(function* (
  lookup: CapabilityLookup,
  source: PlanCapabilitySource,
  provider: ProviderId,
): Effect.fn.Return<ResolvedPlacement, ProviderSelectionError> {
  if (typeof source === "object") {
    if (source.placed.provider !== provider)
      return yield* new ProviderConfigError({
        providerId: provider,
        operation: "plan",
        message: `The app plans on provider ${provider}, but its capabilities were read from provider ${source.placed.provider}.`,
        remediation: `Plan the app on provider ${source.placed.provider}, or select provider ${provider} and retry.`,
      });
    return { placement: source.placed, refusal: FINAL };
  }
  switch (source) {
    case "live":
      return { placement: yield* liveCapabilities(lookup, provider), refusal: FINAL };
    case "available":
      return yield* liveCapabilities(lookup, provider).pipe(
        Effect.map((placement): ResolvedPlacement => ({ placement, refusal: FINAL })),
        Effect.catchTag("ProviderUnavailableError", (unavailable) => {
          const capabilities = lookup.declared(provider);
          return capabilities === undefined
            ? Effect.fail(unavailable)
            : Effect.succeed<ResolvedPlacement>({
                placement: { provider, capabilities },
                refusal: { _tag: "Unreachable", unavailable },
              });
        }),
      );
    case "declared-first": {
      const capabilities = lookup.declared(provider);
      return capabilities === undefined
        ? { placement: yield* liveCapabilities(lookup, provider), refusal: FINAL }
        : { placement: { provider, capabilities }, refusal: { _tag: "AskLive" } };
    }
    default:
      return absurd(source);
  }
});

/** One provider's capabilities from `source`, for a caller that does not plan. */
export const providerCapabilities = Effect.fn("ProviderCapabilities.resolve")(function* (
  source: Exclude<PlanCapabilitySource, { readonly placed: ProviderPlacement }>,
  provider: ProviderId,
) {
  const registry = yield* RuntimeProviderRegistry;
  const plugins = yield* Effect.serviceOption(PluginRegistry);
  const paths = yield* Effect.serviceOption(PathsService);
  const declared: DeclaredCapabilities = Option.isSome(paths)
    ? declaredCapabilitiesFrom(Option.getOrUndefined(plugins), paths.value.platform)
    : () => undefined;
  return (yield* resolvePlacement({ registry, declared }, source, provider)).placement.capabilities;
});

type Refusal = CapabilityError | PublicationUnsupportedError;

/**
 * Plans with capabilities from `source`. `plan` asks for the placement once it knows the plan's
 * provider; a capability refusal is then answered by the policy of the placement it got.
 */
export const planWithCapabilitySource = Effect.fnUntraced(function* <A, E, R>(
  lookup: CapabilityLookup,
  source: PlanCapabilitySource,
  plan: (placementFor: PlacementFor<ProviderSelectionError>) => Effect.Effect<A, E | Refusal, R>,
): Effect.fn.Return<A, E | Refusal | ProviderSelectionError, R> {
  const resolved = yield* Ref.make<ResolvedPlacement | undefined>(undefined);
  const placementFor: PlacementFor<ProviderSelectionError> = (provider) =>
    resolvePlacement(lookup, source, provider).pipe(
      Effect.tap((placement) => Ref.set(resolved, placement)),
      Effect.map(({ placement }) => placement),
    );
  const answer = (refusal: Refusal) =>
    Effect.flatMap(Ref.get(resolved), (placed): Effect.Effect<A, E | Refusal | ProviderSelectionError, R> => {
      if (placed === undefined) return Effect.fail(refusal);
      switch (placed.refusal._tag) {
        case "Final":
          return Effect.fail(refusal);
        case "Unreachable":
          return Effect.fail(placed.refusal.unavailable);
        case "AskLive":
          return liveCapabilities(lookup, placed.placement.provider).pipe(
            Effect.catchTag("ProviderUnavailableError", () => Effect.fail(refusal)),
            Effect.flatMap((live) =>
              plan((provider) =>
                resolvePlacement(lookup, { placed: live }, provider).pipe(
                  Effect.map(({ placement }) => placement),
                ),
              ),
            ),
          );
        default:
          return absurd(placed.refusal);
      }
    });
  return yield* plan(placementFor).pipe(
    Effect.catchIf(
      (error): error is Refusal =>
        Predicate.isTagged(error, "CapabilityError") ||
        Predicate.isTagged(error, "PublicationUnsupportedError"),
      answer,
    ),
  );
});
