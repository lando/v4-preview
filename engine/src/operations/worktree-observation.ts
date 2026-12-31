import type { GitWorktree } from "@lando/git/worktrees";
import { AppWorktreeError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlanBase,
  type AppWorktreeInfo,
  type ServiceConnection,
  normalizeAppSlug,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import type { StateStore } from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { Effect, Result } from "effect";
import { readAppDataIdentity } from "../planner/data-identity.ts";
import { matchesAppPlanIdentity } from "../providers/app-plan-identity.ts";
import { collectObservedConnections, observeService } from "./connection-collector.ts";
import { type HostInventory, observeHostInventory } from "./host-inventory.ts";
import { readLocalWorktree } from "./worktree-local.ts";
import { provisionAdvice, readProvision } from "./worktree-provision.ts";

export const exactUserPlan = (plan: AppPlanBase, path: string): boolean =>
  planAppIdentity(plan).appRoot === path &&
  plan.id !== "global" &&
  matchesAppPlanIdentity(plan, { kind: "user", id: plan.id });

const connectionAddress = (connection: ServiceConnection): string | undefined =>
  connection.binding === "pending" || connection.state !== "active"
    ? undefined
    : (connection.url ??
      `${connection.protocol}://${connection.host.includes(":") ? `[${connection.host}]` : connection.host}:${connection.port}`);

export const describeWorktree = Effect.fnUntraced(function* (
  tree: GitWorktree,
  inventory: HostInventory,
  fallbackName?: string,
): Effect.fn.Return<AppWorktreeInfo, never, StateStore> {
  const plans = inventory.appliedPlans.filter((plan) => exactUserPlan(plan, tree.path));
  const runtime = inventory.snapshots.flatMap((snapshot) =>
    snapshot.services.filter(({ appRoot, app }) => appRoot === tree.path && app !== "global"),
  );
  const active = runtime.some(({ status }) => status === "running" || status === "restarting");
  const plan =
    plans.find((entry) => runtime.some((row) => row.providerId === entry.provider && row.app === entry.id)) ??
    plans[0];
  const root = AbsolutePath.make(tree.path);
  const data = yield* readAppDataIdentity(planAppIdentity({ root })).pipe(
    Effect.catch(() => Effect.succeed(null)),
  );
  const dataName = data?.name ?? (plan && (planAppIdentity(plan).dataName ?? plan.name));
  const status = active
    ? "active"
    : plan !== undefined || runtime.length > 0 || data !== null
      ? "stopped"
      : "uninitialized";
  const routes = new Set<string>();
  const connections = new Set<string>();
  for (const entry of plans) {
    const observations = runtime
      .filter((row) => row.providerId === entry.provider && row.app === entry.id)
      .map((row) => observeService(entry, row));
    const projected = yield* collectObservedConnections(entry, observations);
    for (const row of projected) {
      for (const route of row.routes)
        if (route.state === "active" && route.url !== undefined) routes.add(route.url);
      for (const connection of row.connections) {
        const address = connectionAddress(connection);
        if (address !== undefined) connections.add(address);
      }
    }
  }
  const pending = yield* Effect.result(readProvision(root));
  const provisioning = Result.isFailure(pending)
    ? {
        phase: "unknown" as const,
        remediation: storeErrorRemediation(
          pending.failure,
          "Repair the unreadable worktree seed record before retrying.",
        ),
      }
    : pending.success === null
      ? undefined
      : pending.success.appRoot === root
        ? { phase: pending.success.phase, remediation: provisionAdvice[pending.success.phase] }
        : {
            phase: "unknown" as const,
            remediation: "Repair the unreadable worktree seed record before retrying.",
          };
  const name =
    plan?.name ??
    runtime[0]?.app ??
    fallbackName ??
    (Result.isSuccess(pending) && pending.success?.appRoot === root ? pending.success.name : undefined);
  return {
    path: tree.path,
    head: tree.head,
    ...(tree.branch === undefined ? {} : { branch: tree.branch }),
    main: tree.main,
    ...(name === undefined ? {} : { name }),
    ...(dataName === undefined ? {} : { dataName }),
    status,
    ...(provisioning === undefined ? {} : { provisioning }),
    routes: [...routes].sort(),
    connections: [...connections].sort(),
  };
});

export const observeWorktrees = Effect.fnUntraced(function* (trees: readonly GitWorktree[]) {
  const inventory = yield* observeHostInventory({ retryCommand: "lando worktree:list" });
  return yield* Effect.forEach(trees, (tree) =>
    Effect.gen(function* () {
      const local = tree.prunable
        ? undefined
        : yield* readLocalWorktree(tree.path).pipe(Effect.catch(() => Effect.succeed(undefined)));
      return yield* describeWorktree(tree, inventory, local?.name);
    }),
  );
});

export const refuseTakenWorktreeName = Effect.fnUntraced(function* (
  trees: readonly GitWorktree[],
  target: { readonly path: AppPlanBase["root"]; readonly name: string; readonly slug: string },
) {
  const { path, name, slug } = target;
  const appId = normalizeAppSlug(name, path);
  const inventory = yield* observeHostInventory({ retryCommand: "lando worktree:create" });
  const applied = inventory.appliedPlans.find(
    (plan) => (plan.id === appId || planDataId(plan) === appId) && planAppIdentity(plan).appRoot !== path,
  );
  const occupied = inventory.snapshots.some((snapshot) =>
    snapshot.services.some(
      (row) => row.app === appId && row.containerId !== undefined && row.appRoot !== path,
    ),
  );
  let reserved = false;
  for (const tree of trees) {
    if (tree.path === path || tree.prunable) continue;
    const local = yield* readLocalWorktree(tree.path).pipe(Effect.catch(() => Effect.succeed(undefined)));
    if (local?.name === name || local?.["x-lando-worktree"].slug === slug) {
      reserved = true;
      break;
    }
  }
  if (applied !== undefined || occupied || reserved)
    return yield* new AppWorktreeError({
      reason: "name-in-use",
      path,
      message: `Another app or worktree already uses ${name} or its worktree slug.`,
      remediation: "Choose a different worktree name.",
    });
});
