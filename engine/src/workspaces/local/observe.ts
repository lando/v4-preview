import { resolveGitCommit } from "@lando/git/commits";
import type { InertGitHost } from "@lando/git/inert-git";
import type { GitRepositoryError } from "@lando/git/repository-error";
import { findWorkspaceRepository } from "@lando/git/workspace-repository";
import { clonedServiceParent } from "@lando/sdk/schema";
import { Duration, Effect, Option, type Scope } from "effect";
import {
  observePlanRoutes,
  observeService,
  projectObservedServices,
} from "../../operations/connection-collector.ts";
import type { HostInventory } from "../../operations/host-inventory.ts";
import { exactUserPlan } from "../../operations/worktree-observation.ts";
import type { WorkspaceCapabilityError, WorkspaceObservation } from "../capabilities.ts";
import { workspaceFolder } from "../folder.ts";
import { unavailable } from "../receipts.ts";
import type { TargetWorkspace } from "../state.ts";

export type WorkspaceDetails = {
  readonly appName?: string;
  readonly routes?: readonly string[];
  /** Every database `lando db:seed` can pick from, and whether it can copy into it from another app. */
  readonly databases: readonly { readonly service: string; readonly copies: boolean }[];
};

const HEAD_TIMEOUT_MS = 5_000;

export const workspaceRuntime = (inventory: HostInventory, root: string): WorkspaceObservation["runtime"] => {
  const runtime = inventory.snapshots.flatMap((snapshot) =>
    snapshot.services.filter(({ appRoot, app }) => appRoot === root && app !== "global"),
  );
  if (runtime.some(({ status }) => status === "running" || status === "restarting")) return "running";
  if (inventory.providerIds.length === 0) return "unknown";
  if (inventory.listError !== undefined || inventory.dataRootError !== undefined) return "unknown";

  const holders = new Set<string>();
  for (const plan of inventory.appliedPlans) {
    if (exactUserPlan(plan, root)) holders.add(String(plan.provider));
  }
  for (const service of runtime) holders.add(String(service.providerId));

  if (holders.size === 0) {
    return inventory.appliedStateErrors.length > 0 ||
      inventory.unobservedHoldingsFailures.length > 0 ||
      inventory.newerVersionIssues.length > 0 ||
      inventory.ownershipErrors.size > 0
      ? "unknown"
      : "absent";
  }
  const confirmed = new Set(inventory.confirmedProviderIds.map(String));
  const idle = new Set(inventory.idleProviderIds.map(String));
  return [...holders].some((providerId) => !confirmed.has(providerId) && !idle.has(providerId))
    ? "unknown"
    : "stopped";
};

export const workspaceDetails = Effect.fnUntraced(function* (inventory: HostInventory, root: string) {
  const plans = inventory.appliedPlans.filter((plan) => exactUserPlan(plan, root));
  const runtime = inventory.snapshots.flatMap((snapshot) =>
    snapshot.services.filter(({ appRoot, app }) => appRoot === root && app !== "global"),
  );
  const plan =
    plans.find((entry) => runtime.some((row) => row.providerId === entry.provider && row.app === entry.id)) ??
    plans[0];

  const routes = new Set<string>();
  let routesUnknown = workspaceRuntime(inventory, root) === "unknown";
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
  (host: InertGitHost, inventory: Effect.Effect<HostInventory, never, Scope.Scope>) =>
  (workspace: TargetWorkspace) =>
    Effect.gen(function* (): Effect.fn.Return<WorkspaceObservation, never, Scope.Scope> {
      let root = workspace.checkout?.root;
      if (root === undefined) {
        const path = workspaceFolder(workspace.repository.root, workspace.name, workspace.id);
        const result = yield* Effect.result(findWorkspaceRepository(host, { path, token: workspace.id }));
        if (result._tag === "Failure") return { runtime: "unknown" };
        const found = result.success;
        if (found.state === "absent" || found.state === "foreign")
          return { runtime: "absent", drained: true } as const;
        root = found.pin.root;
      }
      const runtime = workspaceRuntime(yield* inventory, root);
      return runtime === "stopped" || runtime === "absent" ? { runtime, drained: false } : { runtime };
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
