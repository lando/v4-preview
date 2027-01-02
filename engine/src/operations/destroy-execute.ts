import { hasExactVolumeTeardown } from "@lando/container-runtime/provider-assembly";
import type { DestroyAppError, DestroyAppOptions } from "@lando/sdk/app";
import type { AbsolutePath } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import { cachePolicyForTeardown, withPlanVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { planUsesEphemeralSteps } from "../planner/resource-capabilities.ts";
import { TeardownProvider, resolveAppPlacement } from "../providers/app-placement.ts";
import { withAppMutationLock } from "./app-mutation-lock.ts";
import { type TeardownResolution, validateResolvedAppTarget } from "./applied-state-target.ts";
import { executeLockedTeardown } from "./destroy-execute-locked.ts";
import { prepareDestroyFileSync } from "./destroy-file-sync.ts";
import { type TeardownPlan, planUserTeardown, uniqueDestroyRefs } from "./destroy-plan.ts";
import { missingDestroyRoots, recordedDestroyRoots, withDestroyRoots } from "./destroy-resolution.ts";
import { forgetScopedAppliedTeardown } from "./forget-applied-record.ts";
import type { RootRecovery } from "./missing-root-recovery.ts";
import { type RetirementReceipt, prepareSupersededRealizations } from "./superseded-realizations.ts";

export const executeTeardown = Effect.fn("AppOperation.executeTeardown")(function* (plan: TeardownPlan) {
  const target = plan.target;
  const work = Effect.gen(function* () {
    const registry = yield* RuntimeProviderRegistry;
    if (target === undefined) return yield* executeLockedTeardown(plan);
    const provider = yield* registry.select(target.plan);
    if (hasExactVolumeTeardown(provider) && (plan.options.volumes || plan.options.purgeCaches))
      return yield* executeLockedTeardown(plan);
    const stateStore = yield* StateStore;
    const authored = plan.authored?.plan;
    return yield* withPlanVolumeCoordination({
      plan: target.plan,
      // Ephemeral steps' one-offs mount the authored plan's volumes, locked here in order.
      additionalPlans: [
        ...(plan.applied === undefined ? [] : [plan.applied.plan]),
        ...(authored !== undefined && planUsesEphemeralSteps(authored.events) ? [authored] : []),
      ],
      provider,
      stateStore,
      cachePolicy: cachePolicyForTeardown(plan.options),
      body: () => executeLockedTeardown(plan),
    });
  }).pipe(
    Effect.flatMap(({ result, retainManagedScope }) =>
      plan.managedOwner !== undefined && !retainManagedScope
        ? Effect.as(plan.managedOwner.close, result)
        : Effect.succeed(result),
    ),
  );
  const refs =
    plan.refs.length === 0 ? [{ kind: "user" as const, id: plan.name, root: plan.root }] : plan.refs;
  return yield* [...refs]
    .sort((a, b) => `${a.root}\0${a.id}`.localeCompare(`${b.root}\0${b.id}`))
    .reduceRight((body, ref) => withAppMutationLock(ref, body), work);
});

export const runTeardown = Effect.fnUntraced(function* <E, R>(
  resolution: TeardownResolution,
  options: DestroyAppOptions,
  request: Parameters<typeof planUserTeardown<E, R>>[2] & {
    readonly recovery?: RootRecovery;
    readonly managedOwner?: TeardownPlan["managedOwner"];
  },
) {
  const root = resolution.kind === "applied" ? resolution.target.root : resolution.root;
  const id =
    resolution.kind === "applied"
      ? resolution.target.app.id
      : resolution.kind === "orphans"
        ? resolution.groups[0]?.appId
        : resolution.kind === "owned"
          ? resolution.ownership[0]?.appIds[0]
          : undefined;
  return yield* withAppMutationLock(
    { id: id ?? root, root, kind: resolution.kind === "applied" ? resolution.target.app.kind : "user" },
    Effect.gen(function* () {
      let retire: Effect.Effect<RetirementReceipt | undefined, DestroyAppError> | undefined;
      if (resolution.kind === "applied") {
        if (request.byRoot === undefined) yield* validateResolvedAppTarget(resolution.target);
        if (request.recovery === undefined) {
          const forgotten = yield* forgetScopedAppliedTeardown(
            resolution.target,
            options,
            request.managedOwner,
          );
          if (forgotten !== undefined) return forgotten;
        }
      }
      if (resolution.kind === "applied" && resolution.target.app.kind === "user") {
        const desired = resolution.target;
        const placement = yield* resolveAppPlacement(
          resolution.reconcileApp ?? desired.app,
          desired.plan.provider,
          yield* TeardownProvider,
        );
        const target: ResolvedAppTarget =
          placement.plan === undefined ? desired : { ...desired, phase: "applied", plan: placement.plan };
        if (placement.superseded.length > 0) {
          const registry = yield* RuntimeProviderRegistry;
          yield* registry.resolveTeardownEvidence(target.root, {
            ...target.app,
            id: placement.plan?.id ?? placement.superseded[0]?.id ?? target.app.id,
          });
          const provider = yield* registry.select(placement.plan ?? placement.superseded[0] ?? target.plan);
          yield* prepareDestroyFileSync(target, provider, placement.plan);
          retire = yield* prepareSupersededRealizations(target, placement.superseded, {
            provider,
            volumes: options.volumes === true,
            purgeCaches: options.purgeCaches === true,
            narration: "teardown",
          });
        }
      }
      const plan = yield* planUserTeardown(resolution, options, request);
      // Backup identities belong in the event bracket, never in the evidence for engine teardown.
      const { recovery, managedOwner } = request;
      return yield* executeTeardown({
        ...plan,
        ...(managedOwner === undefined ? {} : { managedOwner }),
        ...(retire === undefined ? {} : { retire }),
        ...(recovery === undefined
          ? {}
          : {
              recovery,
              evidence: plan.evidence ?? "snapshots",
              refs: uniqueDestroyRefs([...plan.refs, ...recovery.refs]),
            }),
      });
    }),
  );
});

export const runMissingTeardown = Effect.fnUntraced(function* (
  root: string,
  options: DestroyAppOptions,
  recovery?: RootRecovery,
) {
  return yield* withDestroyRoots(
    yield* missingDestroyRoots(root),
    options,
    ({ resolution, candidates, preparedOwners }) =>
      runTeardown(resolution, options, {
        desired: Effect.succeed(undefined),
        preparedOwners,
        snapshotRoots: candidates,
        byRoot: "missing",
        ...(recovery === undefined ? {} : { recovery }),
      }),
  );
});

export const runRecordedTeardown = Effect.fnUntraced(function* (
  root: AbsolutePath,
  options: DestroyAppOptions,
) {
  return yield* withDestroyRoots(
    yield* recordedDestroyRoots(root),
    options,
    ({ resolution, preparedOwners }) =>
      runTeardown(resolution, options, {
        desired: Effect.succeed(undefined),
        preparedOwners,
        byRoot: "recorded",
      }),
  );
});
