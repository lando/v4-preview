import { resolveGitCommit } from "@lando/git/commits";
import type { InertGitHost } from "@lando/git/inert-git";
import type { GitRepositoryError } from "@lando/git/repository-error";
import { inspectWorkspaceFolder } from "@lando/git/workspace-repository";
import { shellArg } from "@lando/paths/shell-quote";
import { WorkspaceSourceError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  ProviderId,
  type WorkspaceInfo,
  clonedServiceParent,
  isActiveRunStatus,
  isIdleRunStatus,
} from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Duration, Effect, Option, type Scope } from "effect";
import {
  observePlanRoutes,
  observeService,
  projectObservedServices,
} from "../../operations/connection-collector.ts";
import type { HostInventory } from "../../operations/host-inventory.ts";
import { exactUserPlan } from "../../operations/worktree-observation.ts";
import type { WorkspaceCapabilityError, WorkspaceObservation } from "../capabilities.ts";
import { unavailable } from "../receipts.ts";
import { currentRequestIn, workspaceIn } from "../selectors.ts";
import type { TargetState, TargetWorkspace } from "../state.ts";
import { workspaceRuntimeRoot } from "./git.ts";
import { limitEvidence } from "./limits.ts";

export type WorkspaceDetails = {
  readonly appName?: string;
  readonly routes?: readonly string[];
  /** Every database `lando db:seed` can pick from, and whether it can copy into it from another app. */
  readonly databases: readonly { readonly service: string; readonly copies: boolean }[];
  /** Unpopulated submodules and unexpanded Git LFS pointers in a newly created workspace. */
  readonly uninitialized?: {
    readonly submodules: readonly string[];
    readonly lfsFiles: readonly string[];
  };
};

const HEAD_TIMEOUT_MS = 5_000;

/** What every provider says, and which of the silent ones have something recorded for an app folder. */
export type WorkspaceInventory = HostInventory & {
  /**
   * Of the providers that could not be observed or are not running, those whose records name this folder, or
   * cannot be read. The others never held anything of its app.
   */
  readonly recordedAt: (root: string) => Effect.Effect<ReadonlySet<string>>;
};

export const withRecordedOwners = Effect.fnUntraced(function* (inventory: HostInventory) {
  const { resourceOwnership } = yield* RuntimeProviderRegistry;
  const silent = [
    ...new Set([
      ...inventory.unobservedHoldingsFailures.map(({ providerId }) => ProviderId.make(providerId)),
      ...inventory.idleProviderIds,
    ]),
  ];
  return {
    ...inventory,
    recordedAt: Effect.fnUntraced(function* (root: string) {
      const recorded = yield* Effect.filter(silent, (id) =>
        resourceOwnership === undefined
          ? Effect.succeed(true)
          : resourceOwnership(id, AbsolutePath.make(root)).pipe(
              Effect.map(
                (record) =>
                  record !== undefined && (record.appIds.length > 0 || (record.members?.length ?? 0) > 0),
              ),
              Effect.orElseSucceed(() => true),
            ),
      );
      return new Set(recorded.map(String));
    }),
  } satisfies WorkspaceInventory;
});

const workspaceServices = ({ snapshots }: HostInventory, root: string) =>
  snapshots.flatMap(({ services }) =>
    services.filter(({ appRoot, app }) => appRoot === root && app !== "global"),
  );

/** The providers that hold the workspace's app, by its applied plan or its containers. */
export const holderProviders = (inventory: HostInventory, root: string): ReadonlySet<string> =>
  new Set([
    ...inventory.appliedPlans.flatMap((plan) => (exactUserPlan(plan, root) ? [String(plan.provider)] : [])),
    ...workspaceServices(inventory, root).map(({ providerId }) => String(providerId)),
  ]);

const silentHolders = (inventory: HostInventory, root: string) => {
  const answered = new Set([...inventory.confirmedProviderIds, ...inventory.idleProviderIds].map(String));
  return [...holderProviders(inventory, root)].filter((id) => !answered.has(id));
};

/** The providers that may hold something of the workspace's app and did not say what. */
export const silentProviders = Effect.fnUntraced(function* (inventory: WorkspaceInventory, root: string) {
  const recorded = yield* inventory.recordedAt(root);
  const unobserved = inventory.unobservedHoldingsFailures.map(({ providerId }) => providerId);
  // An applied state that cannot be read does not say whose it is, so it can be the one that is missing.
  const unreadable =
    holderProviders(inventory, root).size > 0
      ? []
      : [
          ...inventory.appliedStateErrors.map(({ providerId }) => providerId),
          ...inventory.newerVersionIssues.map(({ providerId }) => providerId),
          ...inventory.ownershipErrors.keys(),
        ];
  return [
    ...new Set([
      ...silentHolders(inventory, root),
      ...unobserved.filter((id) => recorded.has(id)),
      ...unreadable.map(String),
    ]),
  ];
});

export const workspaceRuntime = Effect.fnUntraced(function* (
  inventory: WorkspaceInventory,
  root: string,
): Effect.fn.Return<WorkspaceObservation["runtime"]> {
  const services = workspaceServices(inventory, root);
  if (services.some(({ status }) => isActiveRunStatus(status))) return "running";
  if (!services.every(({ status }) => isIdleRunStatus(status))) return "unknown";
  if (inventory.providerIds.length === 0) return "unknown";
  if (inventory.listError !== undefined || inventory.dataRootError !== undefined) return "unknown";
  if (holderProviders(inventory, root).size > 0)
    return silentHolders(inventory, root).length > 0 ? "unknown" : "stopped";
  return (yield* silentProviders(inventory, root)).length > 0 ? "unknown" : "absent";
});

/** What the plans behind the running containers say. One provider that can't limit them outweighs the rest. */
const runningLimits = (inventory: HostInventory, root: string) => {
  const running = workspaceServices(inventory, root).filter(({ status }) => isActiveRunStatus(status));
  const evidence = inventory.appliedPlans
    .filter(
      (plan) =>
        exactUserPlan(plan, root) &&
        running.some(({ providerId, app }) => providerId === plan.provider && app === plan.id),
    )
    .flatMap((plan) => limitEvidence(plan) ?? []);
  return evidence.find(({ applied }) => !applied) ?? evidence[0];
};

export const workspaceDetails = Effect.fnUntraced(function* (inventory: WorkspaceInventory, root: string) {
  const plans = inventory.appliedPlans.filter((plan) => exactUserPlan(plan, root));
  const runtime = workspaceServices(inventory, root);
  const plan =
    plans.find((entry) => runtime.some((row) => row.providerId === entry.provider && row.app === entry.id)) ??
    plans[0];

  const routes = new Set<string>();
  let routesUnknown = (yield* workspaceRuntime(inventory, root)) === "unknown";
  for (const entry of plans) {
    const routeEvidence = yield* observePlanRoutes(entry);
    const observations = runtime
      .filter((row) => row.providerId === entry.provider && row.app === entry.id)
      .map((row) => observeService(entry, row));
    const projected = projectObservedServices(entry, observations, routeEvidence);
    const active = projected.flatMap((row) =>
      row.routes.flatMap(({ state, url }) => (state === "active" && url !== undefined ? [url] : [])),
    );
    for (const url of active) routes.add(url);
    if (entry.routes.length > 0 && active.length === 0 && routeEvidence?.observation.status !== "missing")
      routesUnknown = true;
  }
  const databases = Object.values(plan?.services ?? {})
    .filter(
      (service) =>
        clonedServiceParent(service) === undefined &&
        (service.connection !== undefined || service.sqlite !== undefined),
    )
    .map((service) => ({
      service: String(service.name),
      copies: service.connection !== undefined && service.connection.family !== "mssql",
    }));

  return {
    ...(plan === undefined ? {} : { appName: plan.name }),
    ...(routes.size > 0 || !routesUnknown ? { routes: [...routes].sort() } : {}),
    databases,
  } satisfies WorkspaceDetails;
});

export const workspaceObserver =
  (
    host: InertGitHost,
    inventory: Effect.Effect<WorkspaceInventory, never, Scope.Scope>,
    drained?: (root: AbsolutePath, workspace: TargetWorkspace) => Effect.Effect<boolean>,
  ) =>
  (workspace: TargetWorkspace) =>
    Effect.gen(function* (): Effect.fn.Return<WorkspaceObservation, never, Scope.Scope> {
      const result = yield* Effect.result(workspaceRuntimeRoot(host, workspace));
      if (result._tag === "Failure") return { runtime: "unknown" };
      const root = result.success;
      if (root === undefined) return { runtime: "absent", drained: true };
      const current = yield* inventory;
      const runtime = yield* workspaceRuntime(current, root);
      switch (runtime) {
        case "stopped":
        case "absent":
          return { runtime, drained: yield* drained?.(root, workspace) ?? Effect.succeed(false) };
        case "running": {
          const limits = runningLimits(current, root);
          return { runtime, ...(limits === undefined ? {} : { limits }) };
        }
        case "unknown":
          return { runtime };
      }
    });

export const workspaceHead =
  (host: InertGitHost, timeoutMs = HEAD_TIMEOUT_MS) =>
  (workspace: TargetWorkspace): Effect.Effect<string, WorkspaceCapabilityError | GitRepositoryError> =>
    Effect.gen(function* () {
      if (workspace.checkout === undefined) return yield* Effect.fail(unavailable());
      const head = yield* resolveGitCommit(host, workspace.checkout, "HEAD").pipe(
        Effect.timeoutOption(Duration.millis(timeoutMs)),
      );
      if (Option.isNone(head)) return yield* Effect.fail(unavailable());
      return head.value;
    });

/** Inspect the directory itself without opening Git or following a replacement link. */
export const workspaceFolderProblem = Effect.fnUntraced(function* (
  state: TargetState | null,
  row: WorkspaceInfo,
  operation?: "start" | "stop",
) {
  if (!state || !row.directory) return;
  const item = workspaceIn(state, row.workspaceId);
  if (!item?.checkout || item.generation !== row.generation || item.checkout.root !== row.directory) return;
  // The removal itself can move the folder. Its own recovery instructions take precedence.
  if (currentRequestIn(state, item)?.intent.method === "remove") return;
  const result = yield* Effect.result(inspectWorkspaceFolder(item.checkout, item.id));
  if (result._tag === "Failure" || result.success === "present") return;
  // An otherwise pinned checkout can still be stopped without running its own events.
  if (operation === "stop" && result.success === "unverified") return;
  const problem = result.success === "unverified" ? "missing its matching ownership marker" : result.success;
  return new WorkspaceSourceError({
    reason: result.success === "missing" ? "not-a-repository" : "git-redirected",
    message: `The workspace ${row.name} folder is ${problem}.`,
    remediation: `Run \`lando workspace:remove ${shellArg(row.name)}\`.`,
  });
});
