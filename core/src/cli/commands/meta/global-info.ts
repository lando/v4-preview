import {
  type LoadGlobalPlanServices,
  type LoadObservedGlobalPlanError,
  loadGlobalPlan,
  loadObservedGlobalPlan,
} from "@lando/engine/global-app/catalog";
import { selectGlobalServices } from "@lando/engine/operations/global-common";
import { infoForPlan } from "@lando/engine/operations/info";
import { listLeftovers } from "@lando/engine/operations/owned-containers";
import type { InfoAppError } from "@lando/sdk/app";
import type {
  ComposeKeyRejectedError,
  LandofileLoadExpressionError,
  ToolingExecError,
} from "@lando/sdk/errors";
import type { AppPlanBase, InfoAppResult } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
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

const selectPlanForServices = (
  plan: AppPlanBase,
  requested: ReadonlyArray<string> | undefined,
): Effect.Effect<AppPlanBase, ToolingExecError> => {
  if (requested === undefined || requested.length === 0) return Effect.succeed(plan);
  return selectGlobalServices({
    commandId: "meta:global:info",
    services: plan.services,
    requested,
    expandDependencies: false,
  }).pipe(
    Effect.map((selected) => ({
      ...plan,
      services: Object.fromEntries(
        Object.entries(plan.services).filter(([, service]) => selected.includes(service)),
      ),
    })),
  );
};

/** Services with a container that the last completed start did not record, as configured now. */
const unrecordedServices = Effect.fnUntraced(function* (plan: AppPlanBase) {
  const registry = yield* RuntimeProviderRegistry;
  const leftovers = yield* registry.select(plan).pipe(
    Effect.flatMap((provider) => listLeftovers(plan, provider)),
    Effect.catch(() => Effect.succeed([])),
  );
  if (leftovers.length === 0) return {};
  const desired = yield* loadGlobalPlan({
    purpose: "existing",
    services: leftovers.map(({ service }) => service),
  }).pipe(Effect.catch(() => Effect.succeed({ materialized: false as const })));
  if (!desired.materialized) return {};
  return Object.fromEntries(
    Object.entries(desired.plan.services).filter(([name]) =>
      leftovers.some(({ service }) => service === name),
    ),
  );
});

export const globalInfo = Effect.fn("GlobalInfo.info")(function* (
  options: GlobalInfoOptions = {},
): Effect.fn.Return<GlobalInfoResult, GlobalInfoError, GlobalInfoServices> {
  const loaded = yield* loadObservedGlobalPlan();
  if (!loaded.materialized) return { app: "global", services: [] };
  const added = yield* unrecordedServices(loaded.plan);
  const combined: AppPlanBase = {
    ...loaded.plan,
    services: { ...loaded.plan.services, ...added },
  };
  const plan = yield* selectPlanForServices(combined, options.services);
  return yield* infoForPlan(plan, combined, { kind: "global", desiredOnly: new Set(Object.keys(added)) });
});
