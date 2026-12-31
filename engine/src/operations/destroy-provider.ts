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
import {
  type RouteWithdrawalMode,
  settleRoutesTask,
  withdrawOwnerRoutes,
} from "../lifecycle/route-withdrawal.ts";
import { verifyActiveVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import {
  stopOwnedHostProxyWorker,
  terminateOwnedHostProxyWorker,
} from "../subsystems/host-proxy/worker-ownership.ts";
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
 * A `stop` removes sockets, credentials, and worker records but keeps the files and directories the
 * stopped containers bind. `stop-unretained` keeps sessions held by another storage realization;
 * `retire` also respects those holds but removes the run directory of an unheld session.
 */
export const cleanupAppWorkers = Effect.fn("AppOperation.cleanupAppWorkers")(function* (
  app: Pick<AppRef, "id" | "root">,
  intent: "stop" | "stop-unretained" | "retire",
) {
  if (intent === "retire") {
    yield* cleanupDestroyWorkers([{ ...app, kind: "all" }]);
    return;
  }
  const paths = yield* PathsService;
  const options = {
    paths: { ...paths.roots, platform: paths.platform },
    privateFileAccess: yield* PrivateFileAccessService,
    preserveRetained: intent === "stop-unretained",
  };
  for (const kind of ["ssh", "gpg"] as const)
    yield* terminateOwnedAgentRelayWorker(app, { ...options, kind }, "stop").pipe(Effect.ignore);
  yield* stopOwnedHostProxyWorker(app, options);
});

const WORKER_KINDS = ["ssh-agent", "gpg-agent", "host-proxy"] as const satisfies ReadonlyArray<
  TeardownPlan["workers"][number]["kind"]
>;

type WorkerCleanup = Pick<AppRef, "id" | "root"> & {
  readonly kind: "all" | (typeof WORKER_KINDS)[number];
};

/** Every worker of the removed apps, except one that serves the app on a provider this teardown leaves alone. */
export const destroyWorkerOwners = (teardown: TeardownPlan): readonly WorkerCleanup[] => {
  const owners = [
    ...(teardown.target === undefined ? [] : [teardown.target.app]),
    ...teardown.groups.map((group) => ({ id: group.appId, root: teardown.root })),
    ...teardown.inventory.flatMap((hint) => hint.appIds.map((id) => ({ id, root: hint.appRoot }))),
    ...teardown.workers.map((worker) => ({ id: worker.appId, root: worker.root })),
  ];
  const unique = new Map(owners.map(({ id, root }) => [`${id}\0${root}`, { id, root }]));
  return [...unique.values()].flatMap((owner): readonly WorkerCleanup[] => {
    const kept = teardown.otherProviderWorkers.filter(
      (worker) => worker.appId === owner.id && worker.root === owner.root,
    );
    if (kept.length === 0) return [{ ...owner, kind: "all" }];
    return WORKER_KINDS.filter((kind) => !kept.some((worker) => worker.kind === kind)).map((kind) => ({
      ...owner,
      kind,
    }));
  });
};

export const cleanupDestroyWorkers = Effect.fn("AppOperation.cleanupDestroyWorkers")(function* (
  owners: readonly WorkerCleanup[],
  tree?: TaskTreeController,
) {
  const reportedRunDirectories: string[] = [];
  if (owners.length === 0) return { changed: false, reportedRunDirectories };
  if (tree !== undefined) yield* tree.startTask("host-proxy");
  const paths = yield* PathsService;
  const privateFileAccess = yield* PrivateFileAccessService;
  const options = {
    paths: { ...paths.roots, platform: paths.platform },
    privateFileAccess,
    preserveRetained: true,
  };
  let changed = false;
  for (const owner of owners) {
    const retained: Array<Exclude<WorkerCleanup["kind"], "all">> = [];
    for (const kind of ["ssh", "gpg"] as const) {
      const worker = `${kind}-agent` as const;
      if (owner.kind !== "all" && owner.kind !== worker) continue;
      const result = yield* terminateOwnedAgentRelayWorker(owner, {
        ...options,
        kind,
      }).pipe(Effect.result);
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
        reportedRunDirectories.push(directory);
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
  return { changed, reportedRunDirectories };
});

/** Destroy withdraws routes for a target, or by canonical root for orphan or inventory evidence or a recorded root. */
const destroyWithdrawsRoutes = (teardown: TeardownPlan): boolean =>
  teardown.byRoot === "recorded" ||
  teardown.target !== undefined ||
  teardown.groups.length > 0 ||
  teardown.inventory.length > 0;

/** Whether destroy runs the "routes" task; without a selectable router withdrawal only warns. */
export const destroyRoutesTaskDeclared = (
  teardown: TeardownPlan,
  router: Option.Option<Pick<RouterServiceShape, "id">>,
): boolean => destroyWithdrawsRoutes(teardown) && Option.isSome(router) && router.value.id !== UNAVAILABLE_ID;

export const destroyRouteOwner = (teardown: TeardownPlan) =>
  teardown.target === undefined
    ? routeOwnerFromRoot(teardown.refs[0]?.id ?? teardown.name, teardown.root)
    : routeOwnerFromPlan(teardown.target.plan);

export const withdrawDestroyRoutes = Effect.fn("AppOperation.withdrawDestroyRoutes")(function* (
  teardown: TeardownPlan,
  tree: TaskTreeController,
  mode: RouteWithdrawalMode,
) {
  if (!destroyWithdrawsRoutes(teardown)) return;
  const declared = Option.isSome(yield* Effect.serviceOption(RouterService));
  if (declared) yield* tree.startTask("routes");
  const withdrawal = yield* withdrawOwnerRoutes(destroyRouteOwner(teardown), mode).pipe(
    Effect.tapError(() => (declared ? tree.failTask("routes") : Effect.void)),
  );
  if (declared) yield* settleRoutesTask(tree, withdrawal);
  return withdrawal;
});
