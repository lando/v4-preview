import type { InfoAppService } from "@lando/sdk/app";
import { type AppPlanBase, type AppRef, ServiceInfoConsistent } from "@lando/sdk/schema";
import {
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { DateTime, Effect, Option } from "effect";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { runtimeOnline } from "../providers/runtime-observation.ts";
import { serviceStateOf } from "./connection-state.ts";
import { type OwnedContainer, listLeftovers } from "./owned-containers.ts";

/** The provider info reads, selected once per request because selecting one queries the engine. */
export const selectInfoProvider = Effect.fnUntraced(function* (plan: AppPlanBase, kind: AppRef["kind"]) {
  const provider = yield* (yield* RuntimeProviderRegistry).select(plan);
  yield* requireOwningEngine(provider, kind, [plan]);
  return provider;
});

/** The leftovers a name outside the plan may refer to; an idle runtime has none it can list. */
export const infoLeftovers = Effect.fnUntraced(function* (plan: AppPlanBase, provider: RuntimeProviderShape) {
  return (yield* runtimeOnline(provider)) ? yield* listLeftovers(plan, provider) : [];
});

/**
 * The leftovers for a request that names no service. The services info observes already report an
 * unreachable runtime or unreadable record, and an app with none needs no runtime at all, so either
 * failure only means no leftover is known. A status check first would cost more than the listing.
 */
export const unnamedInfoLeftovers = (plan: AppPlanBase, provider: RuntimeProviderShape) =>
  listLeftovers(plan, provider).pipe(
    Effect.catchTags({
      ProviderUnavailableError: () => Effect.succeed([]),
      AppliedStateVersionError: () => Effect.succeed([]),
    }),
  );

/** What a container's own inspection reports about its run; a fact it does not report is omitted. */
export const containerRunFacts = ({
  stop,
  exitCode,
  oomKilled,
  restartCount,
  lastStartedAt,
}: ServiceRuntimeInfo): Pick<
  InfoAppService,
  "stop" | "exitCode" | "oomKilled" | "restartCount" | "startedAt"
> => {
  const startedAt =
    lastStartedAt === undefined
      ? undefined
      : Option.getOrUndefined(Option.map(DateTime.make(lastStartedAt), DateTime.formatIso));
  return {
    ...(stop === undefined ? {} : { stop }),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(oomKilled === undefined ? {} : { oomKilled }),
    ...(restartCount === undefined ? {} : { restartCount }),
    ...(startedAt === undefined ? {} : { startedAt }),
  };
};

/** A row built from the container alone, for a leftover that no current configuration describes. */
export const leftoverInfoRow = (
  runtime: OwnedContainer,
  serviceHealth: RuntimeProviderShape["capabilities"]["serviceHealth"],
  removedFromLandofile: boolean,
): InfoAppService =>
  ServiceInfoConsistent.make({
    app: String(runtime.app),
    service: String(runtime.service),
    api: 4,
    type: "unknown",
    provider: String(runtime.providerId),
    primary: false,
    status: serviceStateOf(runtime),
    ...(runtime.parked === true ? { parked: true as const } : {}),
    ...(removedFromLandofile ? { removedFromLandofile: true as const } : {}),
    ...(runtime.imageIdentity === undefined
      ? {}
      : { artifact: { kind: "ref" as const, ref: runtime.imageIdentity } }),
    ...(runtime.health === undefined || serviceHealth === "none"
      ? {}
      : {
          health: {
            state: runtime.health,
            ...(runtime.healthCheckedAt === undefined ? {} : { checkedAt: runtime.healthCheckedAt }),
          },
        }),
    connections: [],
    routes: [],
    ...containerRunFacts(runtime),
  });
