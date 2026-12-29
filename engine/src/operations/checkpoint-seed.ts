import { requireSeedVolumePreparation } from "@lando/container-runtime/seed-volume-preparation";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { AppWorktreeError } from "@lando/sdk/errors";
import { plannedFileSyncSessions } from "@lando/sdk/schema";
import { BuildOrchestrator, RuntimeProvider, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { withTargetPlan } from "../landofile/app-resolution.ts";
import { compensateFailure } from "../lifecycle/failure-compensation.ts";
import { prepareServiceCertificates } from "../lifecycle/service-certificates.ts";
import { withPlanVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { sameKeySet } from "../lifecycle/volume-location.ts";
import { resolveAppIdentity } from "../planner/app-identity.ts";
import { ProjectApprovalRootPin, type RootPin } from "../project-approval/authorize.ts";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { prepareProvider } from "../providers/prepared.ts";
import { withBuildProvider } from "../services/build-orchestrator.ts";
import { refuseTakenAppId } from "./app-id-collision.ts";
import { requireOrdinarySuspensionPlan, requireOrdinarySuspensionRuntime } from "./checkpoint-context.ts";
import { applyWorktreeSeed } from "./checkpoint-seed-apply.ts";
import { logicalSeed, sourcePlanForSeedSuspension } from "./checkpoint-seed-copy.ts";
import { loadSeedInput } from "./checkpoint-seed-input.ts";
import { seedRefused } from "./checkpoint-seed-selection.ts";
import { sqlParticipant } from "./checkpoint-stores.ts";
import { selectRebuildPlan } from "./service-selection.ts";
import { startAppForTarget } from "./start.ts";
import { stopAppForTarget } from "./stop.ts";
import { type WorktreeSeed, planSeedTarget } from "./worktree-profile.ts";
import { type SeedProof, advanceProvision, provisionChanged } from "./worktree-provision.ts";
import { inWorktreeTarget } from "./worktree-repository.ts";
import { seedBinding } from "./worktree-request.ts";
import { seedProof, withSeedLaunch } from "./worktree-seed-guard.ts";

const seedLocked = Effect.fnUntraced(function* (worktree: WorktreeSeed, sourcePin: RootPin | undefined) {
  const { sourceRoot, targetRoot, start, fromCheckpoint, source, request, verifyRequest, pending } = worktree;
  const registry = yield* RuntimeProviderRegistry;
  const { intent, target } = yield* planSeedTarget(worktree);
  const { plan } = target;
  // The seed apply records its plan without preparing or establishing file-sync sessions.
  if (plan.fileSync.length > 0 || plannedFileSyncSessions(plan)?.length !== 0)
    return yield* new AppWorktreeError({
      path: targetRoot,
      reason: "seed-target-file-sync",
      message: "Worktree data cannot be seeded into an app with accelerated file sync.",
      remediation:
        "Set `appMount.accelerate: false` on the target's accelerated services in `.lando.user.yml`, then repeat the same `lando worktree:create` command from the original checkout.",
    });
  // A checkpoint without an applied source reloads the source Landofile, not the target's.
  const input = yield* loadSeedInput({
    sourceRoot,
    target: plan,
    ...(fromCheckpoint === undefined ? {} : { fromCheckpoint }),
  }).pipe(Effect.provideService(ProjectApprovalRootPin, sourcePin));
  if (seedBinding(input.source) !== source) return yield* provisionChanged(sourceRoot);
  const physical = input.stores.flatMap(({ target }) => target.physical ?? []);
  // Bind-backed SQLite has no generation receipt. Only this first launch knows its import finished.
  const phase = physical.length > 0 && physical.length === input.stores.length ? "seeded" : "writing";
  const activate = Effect.fnUntraced(function* (proof: SeedProof) {
    if ((yield* verifyRequest) !== request) return yield* provisionChanged(targetRoot);
    yield* withSeedLaunch({ plan, proof, phase, intent }, startAppForTarget(undefined, target));
  });
  if (pending?.phase === "seeded") {
    const applied = yield* registry.resolveAppliedPlan(targetRoot, undefined, "exact");
    if (
      !start ||
      phase !== "seeded" ||
      !sameKeySet(pending.proof.stores, physical.toSorted()) ||
      applied === undefined ||
      seedBinding(applied) !== intent.target
    )
      return yield* provisionChanged(targetRoot);
    yield* activate(pending.proof);
    return yield* advanceProvision(intent, { operation: "complete" });
  }
  const sourceToSuspend = sourcePlanForSeedSuspension(input);
  if (sourceToSuspend !== undefined) yield* requireOrdinarySuspensionPlan(sourceToSuspend);
  const selected = yield* registry.select(plan);
  if (input.kind === "live") {
    if (input.source.provider !== plan.provider)
      return yield* seedRefused(
        targetRoot,
        "seed-provider-mismatch",
        "Live seeding requires both apps on the same provider and engine.",
      );
    yield* requireOwningEngine(selected, "user", [input.source]);
  }
  yield* requireSeedVolumePreparation(selected);
  const databases = new Set(
    input.kind === "live"
      ? input.stores.filter(({ target }) => target.kind === "sql").map(({ target }) => target.service)
      : [],
  );
  if (databases.size !== 0) {
    const dbPlan = yield* selectRebuildPlan(plan, [...databases]);
    if (Object.values(dbPlan.services).some(({ name }) => !databases.has(name)))
      return yield* seedRefused(
        targetRoot,
        "database-seed-dependencies",
        "Starting the target databases would also start unrelated services before seeding.",
      );
  }
  const participant = input.stores.some(({ target }) => target.kind !== "volume")
    ? yield* sqlParticipant()
    : undefined;
  const provider = yield* prepareProvider(selected);
  if (sourceToSuspend !== undefined)
    yield* requireOrdinarySuspensionRuntime({ plan: sourceToSuspend, provider });
  yield* refuseTakenAppId(target, provider, yield* registry.readAppliedPlanStrict(plan));
  const seed = { input, plan, provider, participant };
  const builds = yield* BuildOrchestrator;
  const { plan: built } = yield* withBuildProvider(builds.build(plan), provider);
  const prepared = yield* prepareServiceCertificates(built);
  const sourceVolumes = new Set(
    input.kind === "live" ? input.stores.flatMap(({ source }) => source.physical ?? []) : [],
  );
  const stateStore = yield* StateStore;
  const fresh = new Set(
    input.stores.flatMap(({ target }) =>
      input.kind === "live" && target.kind === "sql" ? [target.store] : [],
    ),
  );
  const copied = yield* withPlanVolumeCoordination({
    plan,
    additionalPlans:
      sourceVolumes.size === 0
        ? []
        : [{ ...input.source, stores: input.source.stores.filter(({ name }) => sourceVolumes.has(name)) }],
    provider,
    stateStore,
    body: Effect.fnUntraced(function* ({ verify }) {
      yield* verify;
      yield* applyWorktreeSeed(
        { ...seed, prepared },
        target,
        Effect.gen(function* () {
          if ((yield* verifyRequest) !== request) return yield* provisionChanged(targetRoot);
          yield* advanceProvision(intent, { operation: "begin" });
        }),
      );
      yield* verify;
      return yield* seedProof(plan, physical, { phase: "writing", fresh });
    }),
  });
  const finish = Effect.fnUntraced(function* (proof: SeedProof) {
    if (start) {
      if (phase === "seeded") yield* advanceProvision(intent, { operation: "seeded", proof });
      yield* activate(proof);
    }
  });
  if (databases.size === 0) {
    yield* finish(copied.proof);
    return yield* advanceProvision(intent, { operation: "complete" });
  }
  yield* Effect.uninterruptibleMask((restore) => {
    // App-level hooks can run one-off writers outside the selected service set.
    const databaseTarget = withTargetPlan(target, { ...plan, events: {} });
    const stopDatabases = stopAppForTarget({ services: [...databases] }, databaseTarget).pipe(Effect.asVoid);
    const launch = Effect.gen(function* () {
      yield* withSeedLaunch(
        { plan: databaseTarget.plan, fresh, proof: copied.proof },
        startAppForTarget({ services: [...databases] }, databaseTarget).pipe(
          Effect.andThen(logicalSeed(seed).pipe(Effect.provideService(RuntimeProvider, provider))),
        ),
      );
      const seeded = yield* withPlanVolumeCoordination({
        plan,
        provider,
        stateStore,
        body: ({ verify }) => verify.pipe(Effect.andThen(seedProof(plan, physical, { phase: "writing" }))),
      });
      if (seeded.generations !== copied.generations) return yield* provisionChanged(targetRoot);
      yield* finish(seeded.proof);
    });
    return compensateFailure(restore(launch), stopDatabases, "cleanup").pipe(
      Effect.tap(() => (start ? Effect.void : stopDatabases)),
    );
  });
  yield* advanceProvision(intent, { operation: "complete" });
});

/** Seed a distinct app under both root locks, then optionally hand off to ordinary startup. */
export const startSeededWorktree = Effect.fn("AppWorktree.startSeeded")(
  function* (input: WorktreeSeed) {
    const source = (yield* resolveAppIdentity(input.sourceRoot)).appRoot;
    const target = (yield* resolveAppIdentity(input.targetRoot)).appRoot;
    if (source === target)
      return yield* seedRefused(target, "same-owner", "A worktree cannot be seeded from its own app.");
    if (source !== input.sourceRoot || target !== input.targetRoot)
      return yield* seedRefused(
        target,
        "worktree-root-changed",
        "The source or worktree root changed before seeding.",
      );
    yield* inWorktreeTarget(input, seedLocked(input, yield* ProjectApprovalRootPin));
  },
  (body, input) =>
    body.pipe(
      mapFailures((cause) =>
        cause instanceof AppWorktreeError
          ? cause
          : new AppWorktreeError({
              path: input.targetRoot,
              reason: "seed-failed",
              message: cause.message ?? "Could not seed the worktree.",
              remediation:
                causeRemediation(cause) ?? "Inspect the seed failure before starting the worktree.",
              cause,
            }),
      ),
    ),
);
