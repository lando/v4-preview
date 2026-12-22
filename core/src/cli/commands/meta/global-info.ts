import {
  type LoadGlobalPlanServices,
  type LoadObservedGlobalPlanError,
  loadGlobalPlan,
  loadObservedGlobalPlan,
} from "@lando/engine/global-app/catalog";
import { selectGlobalServices } from "@lando/engine/operations/global-common";
import { infoForPlan } from "@lando/engine/operations/info";
import {
  infoLeftovers,
  selectInfoProvider,
  unnamedInfoLeftovers,
} from "@lando/engine/operations/info-leftovers";
import type { InfoAppError } from "@lando/sdk/app";
import type {
  ComposeKeyRejectedError,
  LandofileLoadExpressionError,
  ToolingExecError,
} from "@lando/sdk/errors";
import type { AppPlanBase, InfoAppResult, ServicePlan } from "@lando/sdk/schema";
import type { RuntimeProviderRegistry, RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import type { RenderContext } from "../../renderer-boundary";
import { renderInfoAppResult } from "../info-render";

export interface GlobalInfoOptions {
  readonly services?: ReadonlyArray<string>;
}

export type GlobalInfoResult = InfoAppResult;

export type GlobalInfoError =
  | ComposeKeyRejectedError
  | InfoAppError
  | LoadObservedGlobalPlanError
  | ToolingExecError
  | LandofileLoadExpressionError;
export type GlobalInfoServices = LoadGlobalPlanServices | RuntimeProviderRegistry;

export const renderGlobalInfoResult = (result: GlobalInfoResult, ctx?: RenderContext): string =>
  renderInfoAppResult(result, ctx, false);

/** The leftovers this request can show; a name outside the plan needs them before it is accepted. */
const requestedLeftovers = (
  plan: AppPlanBase,
  provider: RuntimeProviderShape,
  requested: ReadonlyArray<string>,
) => {
  if (requested.length === 0) return unnamedInfoLeftovers(plan, provider);
  return requested.every((name) => Object.hasOwn(plan.services, name))
    ? Effect.succeed([])
    : infoLeftovers(plan, provider);
};

/** The current configuration of these services, or none when it does not plan. */
const configuredServices = Effect.fnUntraced(function* (names: ReadonlyArray<string>) {
  if (names.length === 0) return {};
  const desired = yield* loadGlobalPlan({ purpose: "existing", services: names }).pipe(
    Effect.catch(() => Effect.succeed({ materialized: false as const })),
  );
  if (!desired.materialized) return {};
  return Object.fromEntries(Object.entries(desired.plan.services).filter(([name]) => names.includes(name)));
});

export const globalInfo = Effect.fn("GlobalInfo.info")(function* (
  options: GlobalInfoOptions = {},
): Effect.fn.Return<GlobalInfoResult, GlobalInfoError, GlobalInfoServices> {
  const loaded = yield* loadObservedGlobalPlan();
  if (!loaded.materialized) return { app: "global", services: [] };
  const requested = options.services ?? [];
  const provider = yield* selectInfoProvider(loaded.plan, "global");
  const leftovers = yield* requestedLeftovers(loaded.plan, provider, requested);
  const configured = yield* configuredServices(leftovers.map(({ service }) => service));
  const combined: AppPlanBase = {
    ...loaded.plan,
    services: { ...loaded.plan.services, ...configured },
  };
  const unconfigured = leftovers.filter(({ service }) => !Object.hasOwn(configured, service));
  const selected = new Set(
    (yield* selectGlobalServices<{ readonly name: string; readonly dependsOn: ServicePlan["dependsOn"] }>({
      commandId: "meta:global:info",
      services: {
        ...combined.services,
        ...Object.fromEntries(unconfigured.map(({ service }) => [service, { name: service, dependsOn: [] }])),
      },
      requested,
      expandDependencies: false,
    })).map(({ name }) => name),
  );
  const plan =
    requested.length === 0
      ? combined
      : {
          ...combined,
          services: Object.fromEntries(
            Object.entries(combined.services).filter(([name]) => selected.has(name)),
          ),
        };
  return yield* infoForPlan(plan, combined, {
    kind: "global",
    desiredOnly: new Set(Object.keys(configured)),
    resolvedApplied: loaded.recorded ? loaded.plan : null,
    provider,
    leftovers: () => Effect.succeed(unconfigured.filter(({ service }) => selected.has(service))),
  });
});
