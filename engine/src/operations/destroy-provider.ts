import { join } from "node:path";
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
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, Result } from "effect";
import { routeOwnerFromPlan, routeOwnerFromRoot } from "../lifecycle/route-owner.ts";
import { settleRoutesTask, withdrawOwnerRoutes } from "../lifecycle/route-withdrawal.ts";
import { verifyActiveVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { cleanupHostProxyRunLandoState } from "../subsystems/host-proxy/transport.ts";
import { terminateOwnedHostProxyWorker } from "../subsystems/host-proxy/worker-ownership.ts";
import { cleanupAgentRelayState } from "../subsystems/ssh-agent/cleanup.ts";
import { terminateOwnedAgentRelayWorker } from "../subsystems/ssh-agent/worker-state.ts";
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

const WORKER_KINDS = ["ssh-agent", "gpg-agent", "host-proxy"] as const satisfies ReadonlyArray<
  TeardownPlan["workers"][number]["kind"]
>;

type WorkerCleanup = Pick<AppRef, "id" | "root"> & {
  readonly kind: "all" | (typeof WORKER_KINDS)[number];
};

/** A scoped teardown stops its provider's workers and clears its target's state no other provider's worker uses. */
const scopedWorkerOwners = (
  teardown: TeardownPlan,
  otherProviderWorkers: TeardownPlan["workers"],
): readonly WorkerCleanup[] => {
  const app = teardown.target?.app;
  const ofTarget = (worker: TeardownPlan["workers"][number]) =>
    worker.appId === app?.id && worker.root === app.root;
  const keep = new Set(otherProviderWorkers.filter(ofTarget).map(({ kind }) => kind));
  return [
    ...(app === undefined
      ? []
      : WORKER_KINDS.filter((kind) => !keep.has(kind)).map((kind) => ({ id: app.id, root: app.root, kind }))),
    ...teardown.workers
      .filter((worker) => !ofTarget(worker))
      .map(({ appId: id, root, kind }) => ({ id, root, kind })),
  ];
};

export const destroyWorkerOwners = (teardown: TeardownPlan): readonly WorkerCleanup[] => {
  if (teardown.otherProviderWorkers !== undefined)
    return scopedWorkerOwners(teardown, teardown.otherProviderWorkers);
  const owners = [
    ...(teardown.target === undefined ? [] : [teardown.target.app]),
    ...teardown.groups.map((group) => ({ id: group.appId, root: teardown.root })),
    ...teardown.inventory.flatMap((hint) => hint.appIds.map((id) => ({ id, root: hint.appRoot }))),
    ...teardown.workers.map((worker) => ({ id: worker.appId, root: worker.root })),
  ];
  return [
    ...new Map(
      owners.map((owner) => [`${owner.id}\0${owner.root}`, { ...owner, kind: "all" as const }]),
    ).values(),
  ];
};

export const cleanupDestroyWorkers = Effect.fn("AppOperation.cleanupDestroyWorkers")(function* (
  owners: readonly WorkerCleanup[],
  tree?: TaskTreeController,
) {
  if (owners.length === 0) return false;
  if (tree !== undefined) yield* tree.startTask("host-proxy");
  const paths = yield* PathsService;
  const privateFileAccess = yield* PrivateFileAccessService;
  const options = { paths: { ...paths.roots, platform: paths.platform }, privateFileAccess };
  let changed = false;
  for (const owner of owners) {
    const retained: Array<Exclude<WorkerCleanup["kind"], "all">> = [];
    for (const kind of ["ssh", "gpg"] as const) {
      const worker = `${kind}-agent` as const;
      if (owner.kind !== "all" && owner.kind !== worker) continue;
      const result = yield* terminateOwnedAgentRelayWorker(owner, { ...options, kind }).pipe(Effect.result);
      if (Result.isFailure(result)) retained.push(worker);
      else changed ||= result.success;
    }
    if (owner.kind === "all" || owner.kind === "host-proxy") {
      const result = yield* terminateOwnedHostProxyWorker(owner, options);
      if (result === "retained") retained.push("host-proxy");
      changed ||= result === "terminated";
    }
    yield* publishCommandWarnings(
      retained.map((worker) => {
        const directory =
          worker === "host-proxy"
            ? paths.hostProxyRunDir(owner.id, owner.root)
            : paths.agentRelayRunDir(worker === "ssh-agent" ? "ssh" : "gpg", owner.id, owner.root);
        const record = join(directory, "worker.json");
        return {
          code: "LANDO_WORKER_NOT_STOPPED" as const,
          message: `Could not stop the ${worker} worker for ${owner.id}, so its record was kept.`,
          remediation: `Run the same command again. If the warning repeats, end the process named in ${record}.`,
          context: { app: owner.id, root: owner.root, worker, record },
        };
      }),
    );
  }
  if (tree !== undefined) yield* tree.completeTask("host-proxy");
  return changed;
});

/** Destroy withdraws routes for a target, or by canonical root for orphan or inventory evidence. */
const destroyWithdrawsRoutes = (teardown: TeardownPlan): boolean =>
  teardown.target !== undefined || teardown.groups.length > 0 || teardown.inventory.length > 0;

/** Whether destroy runs the "routes" task; without a selectable router withdrawal only warns. */
export const destroyRoutesTaskDeclared = (
  teardown: TeardownPlan,
  router: Option.Option<Pick<RouterServiceShape, "id">>,
): boolean => destroyWithdrawsRoutes(teardown) && Option.isSome(router) && router.value.id !== UNAVAILABLE_ID;

export const withdrawDestroyRoutes = Effect.fn("AppOperation.withdrawDestroyRoutes")(function* (
  teardown: TeardownPlan,
  tree: TaskTreeController,
) {
  const target = teardown.target;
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
