import type {
  AppPlanBase,
  AppRef,
  ContainerBringDownReceipt,
  ServiceShutdownObservation,
} from "@lando/sdk/schema";
import {
  PathsService,
  RouterService,
  type RouterServiceShape,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import type { TaskTreeController } from "@lando/sdk/task-progress";
import { Effect, Option } from "effect";
import { routeOwnerFromPlan, routeOwnerFromRoot } from "../lifecycle/route-owner.ts";
import { settleRoutesTask, withdrawOwnerRoutes } from "../lifecycle/route-withdrawal.ts";
import { verifyActiveVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { cleanupHostProxyRunLandoState } from "../subsystems/host-proxy/transport.ts";
import { cleanupAgentRelayState } from "../subsystems/ssh-agent/cleanup.ts";
import { UNAVAILABLE_ID } from "../subsystems/unavailable.ts";
import type { TeardownPlan } from "./destroy-plan.ts";
import { mergeShutdownObservations } from "./shutdown-observations.ts";
import { mergeContainerReceipts } from "./stop-receipts.ts";

const removeStrayAppContainers = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  plan: AppPlanBase,
) {
  if (plan.id === "global") return undefined;
  const observed = yield* provider
    .list({ app: plan.id, includeUnplanned: true })
    .pipe(Effect.catch(() => Effect.succeed([])));
  const sources: Array<readonly ServiceShutdownObservation[] | undefined> = [];
  const containers: ContainerBringDownReceipt[] = [];
  for (const service of observed) {
    if (
      service.containerId !== undefined &&
      service.app === plan.id &&
      service.appRoot === (plan.identity?.appRoot ?? plan.root) &&
      !Object.hasOwn(plan.services, service.service)
    ) {
      const { shutdownObservations, ...receipt } = yield* provider.bringDownObserved(service, "remove");
      sources.push(shutdownObservations);
      containers.push(receipt);
    }
  }
  return { containers, shutdownObservations: mergeShutdownObservations(...sources) };
});

export const destroyPlannedProvider = Effect.fn("AppOperation.destroyPlannedProvider")(function* (
  teardown: TeardownPlan & { readonly target: NonNullable<TeardownPlan["target"]> },
  provider: RuntimeProviderShape,
) {
  const target = teardown.target;
  yield* verifyActiveVolumeCoordination(provider);
  const strays = yield* removeStrayAppContainers(provider, target.plan);
  const outcome = yield* provider.bringDown(
    { app: target.plan.id, plan: target.plan },
    {
      containers: "remove",
      volumes: teardown.options.volumes === true,
      ...(teardown.options.purgeCaches === undefined ? {} : { purgeCaches: teardown.options.purgeCaches }),
      removeState: true,
    },
  );
  return {
    outcome,
    containers: mergeContainerReceipts(
      strays?.containers,
      "containers" in outcome ? outcome.containers : undefined,
    ),
    shutdownObservations: mergeShutdownObservations(
      strays?.shutdownObservations,
      outcome.shutdownObservations,
    ),
  };
});

/**
 * Removes an app's host worker state: agent relays, then the host proxy. Each step is best-effort.
 * A `stop` keeps the host proxy's container-facing directory so the stopped containers that bind it
 * start again in place; `retire` removes everything.
 */
export const cleanupAppWorkers = Effect.fn("AppOperation.cleanupAppWorkers")(function* (
  app: Pick<AppRef, "id" | "root">,
  intent: "stop" | "retire",
) {
  const paths = yield* PathsService;
  const roots = { ...paths.roots, platform: paths.platform };
  yield* cleanupAgentRelayState(app, roots, "ssh");
  yield* cleanupAgentRelayState(app, roots, "gpg");
  yield* cleanupHostProxyRunLandoState(app, roots, intent);
});

export const cleanupDestroyWorkers = Effect.fn("AppOperation.cleanupDestroyWorkers")(function* (
  teardown: TeardownPlan,
  tree: TaskTreeController,
) {
  const refs = [...new Map(teardown.refs.map((ref) => [`${ref.id}\0${ref.root}`, ref])).values()];
  if (refs.length === 0) return;
  yield* tree.startTask("host-proxy");
  for (const ref of refs) yield* cleanupAppWorkers(ref, "retire");
  yield* tree.completeTask("host-proxy");
});

/** Destroy withdraws routes for a target, or by canonical root for orphan or inventory evidence. */
const destroyWithdrawsRoutes = (teardown: TeardownPlan): boolean =>
  teardown.target !== undefined || teardown.groups.length > 0 || teardown.inventory.length > 0;

/** Whether destroy runs the "routes" task; without a selectable router withdrawal only warns. */
export const destroyRoutesTaskDeclared = (
  teardown: TeardownPlan,
  router: Option.Option<Pick<RouterServiceShape, "id">>,
): boolean => destroyWithdrawsRoutes(teardown) && Option.isSome(router) && router.value.id !== UNAVAILABLE_ID;

export const cleanupDestroyHostState = Effect.fn("AppOperation.cleanupDestroyHostState")(function* (
  teardown: TeardownPlan,
  tree: TaskTreeController,
) {
  const target = teardown.target;
  yield* cleanupDestroyWorkers(teardown, tree);
  if (!destroyWithdrawsRoutes(teardown)) return;
  const owner =
    target === undefined
      ? routeOwnerFromRoot(teardown.refs[0]?.id ?? teardown.name, teardown.root)
      : routeOwnerFromPlan(target.plan);
  const declared = Option.isSome(yield* Effect.serviceOption(RouterService));
  if (declared) yield* tree.startTask("routes");
  const withdrawal = yield* withdrawOwnerRoutes(owner).pipe(
    Effect.tapError(() => (declared ? tree.failTask("routes") : Effect.void)),
  );
  if (declared) yield* settleRoutesTask(tree, withdrawal);
});
