import { IdleRuntimeGuard } from "@lando/container-runtime/runtime-provider";
import { requireSeedVolumePreparation } from "@lando/container-runtime/seed-volume-preparation";
import {
  admitMemberOn,
  requireCheckpointNotRetiring,
  resolveCheckpoint,
} from "@lando/data-mover/checkpoints";
import { mapFailures } from "@lando/sdk/command-result";
import { isPodmanStorageIdentity, readCurrentEngine } from "@lando/sdk/engine-placement";
import { AppWorktreeError, ProviderUnavailableError } from "@lando/sdk/errors";
import type { AppCheckpointInfo, AppPlanBase, SnapshotInfo, VolumeSnapshotRef } from "@lando/sdk/schema";
import { planAppIdentity, planDataId } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { resolveDesiredAppTargetAtRoot, withResolvedCwd } from "../landofile/app-resolution.ts";
import { resolveAppIdentity } from "../planner/app-identity.ts";
import { ProjectApprovalRootPin, type RootPin } from "../project-approval/authorize.ts";
import { prepareProvider } from "../providers/prepared.ts";
import { appliedStateTarget } from "./applied-state-target.ts";
import { matchesSeedMetadata, seedRefused, seedTargetStore } from "./checkpoint-seed-selection.ts";
import {
  type CheckpointStore,
  checkpointMemberStore,
  checkpointStores,
  defaultCheckpointStores,
  sqlParticipant,
} from "./checkpoint-stores.ts";
import type { WorktreeSeed } from "./worktree-profile.ts";
import { provisionChanged } from "./worktree-provision.ts";
import { seedBinding } from "./worktree-request.ts";

type StorePair<Source extends CheckpointStore = CheckpointStore> = {
  readonly source: Source;
  readonly target: CheckpointStore;
};

type LiveSourceStore = Exclude<CheckpointStore, { readonly kind: "sqlite" }>;

export type SeedInput = {
  readonly source: AppPlanBase;
} & (
  | { readonly kind: "live"; readonly stores: readonly StorePair<LiveSourceStore>[] }
  | {
      readonly kind: "checkpoint";
      readonly checkpoint: AppCheckpointInfo;
      readonly stores: readonly (StorePair & { readonly snapshot: SnapshotInfo })[];
    }
);

export const seedRuntime = Effect.fnUntraced(function* (target: AppPlanBase) {
  const registry = yield* RuntimeProviderRegistry;
  const select = yield* Effect.cached(
    Effect.gen(function* () {
      const provider = yield* registry.select(target);
      yield* requireSeedVolumePreparation(provider);
      const prepare = yield* Effect.cached(prepareProvider(provider));
      return { provider, prepare };
    }),
  );

  const selectNative = Effect.fnUntraced(function* (native: VolumeSnapshotRef, store: string) {
    const mismatch = () =>
      seedRefused(
        target.root,
        "provider-mismatch",
        `Store ${store}: The native snapshot belongs to a different provider or engine.`,
        "Use the same provider and engine that recorded the checkpoint.",
      );
    if (native.provider !== target.provider) return yield* mismatch();
    const { provider, prepare } = yield* select;
    if (provider.id !== native.provider) return yield* mismatch();
    const recorded = native.engine;
    const differs = (current: typeof recorded) =>
      recorded !== undefined && current !== undefined && recorded.fingerprint !== current.fingerprint;
    const requiresMarker = provider.readEngineIdentity !== undefined;
    if (requiresMarker && !isPodmanStorageIdentity(recorded))
      return yield* seedRefused(
        target.root,
        "provider-mismatch",
        `Store ${store}: The native snapshot has no recorded Podman storage marker.`,
        "Use a checkpoint captured with a recorded Podman storage marker.",
      );
    // Admit every member before any preparation or artifact probe can run.
    if (differs(yield* readCurrentEngine(provider))) return yield* mismatch();
    if (!requiresMarker) return { provider, prepare: prepare.pipe(Effect.asVoid) };

    // The probe accepts provider failures; preserve the worktree refusal for the caller.
    const unverified = (cause?: AppWorktreeError) =>
      new ProviderUnavailableError({
        providerId: provider.id,
        operation: "checkpoint-seed",
        message:
          cause?.message ?? `Store ${store}: The native snapshot's recording engine could not be verified.`,
        remediation: cause?.remediation ?? "Use the engine that recorded the checkpoint.",
        cause,
      });
    const verifyAndPrepare = Effect.gen(function* () {
      const current = yield* readCurrentEngine(provider);
      if (differs(current)) return yield* unverified(mismatch());
      if (current === undefined) {
        if (provider.ensureReady === undefined || (yield* provider.getStatus).state !== "idle")
          return yield* unverified();
      }
      const guard = provider.getStatus.pipe(
        mapFailures(() => unverified()),
        Effect.flatMap(({ state }) =>
          state === "idle" && current !== undefined ? Effect.fail(unverified()) : Effect.succeed(state),
        ),
      );
      yield* prepare.pipe(Effect.provideService(IdleRuntimeGuard, guard));
      const verified = yield* readCurrentEngine(provider);
      if (verified === undefined) return yield* unverified();
      if (differs(verified)) return yield* unverified(mismatch());
    });
    return { provider, prepare: verifyAndPrepare };
  });
  return { target, select, selectNative };
});

export const loadSeedInput = Effect.fnUntraced(function* (
  worktree: Pick<WorktreeSeed, "sourceRoot" | "source" | "fromCheckpoint">,
  runtime: Effect.Success<ReturnType<typeof seedRuntime>>,
  sourcePin: RootPin | undefined,
) {
  const { sourceRoot, fromCheckpoint } = worktree;
  const { target } = runtime;
  const owner = yield* resolveAppIdentity(sourceRoot);
  const registry = yield* RuntimeProviderRegistry;
  const applied = yield* registry.resolveAppliedPlan(sourceRoot, undefined, "exact");
  if (applied !== undefined) yield* withResolvedCwd(sourceRoot, appliedStateTarget(applied));
  if (applied === undefined && fromCheckpoint === undefined)
    return yield* seedRefused(
      sourceRoot,
      "source-not-applied",
      "The source app has no applied stores.",
      "Start the source app with `lando start`, then repeat the same `lando worktree:create` command there.",
    );
  // Only the source Landofile reload uses the source pin. Native probes run on the target.
  const source =
    applied ??
    (yield* resolveDesiredAppTargetAtRoot(sourceRoot, "available", "existing").pipe(
      Effect.provideService(ProjectApprovalRootPin, sourcePin),
    )).plan;
  if (seedBinding(source) !== worktree.source) return yield* provisionChanged(sourceRoot);
  if (
    planAppIdentity(source).ownerKey !== owner.ownerKey ||
    source.id === target.id ||
    planDataId(source) === planDataId(target)
  )
    return yield* seedRefused(
      target.root,
      "seed-owner-collision",
      "The source and target must be distinct apps with separate data names.",
    );
  const sourceStores = defaultCheckpointStores(yield* checkpointStores(source));
  const targetStores = defaultCheckpointStores(yield* checkpointStores(target));
  if (source.provider === target.provider) {
    const sourceVolumes = new Set(sourceStores.map(({ physical }) => physical));
    for (const { service, physical } of targetStores) {
      if (physical === undefined || !sourceVolumes.has(physical)) continue;
      return yield* seedRefused(
        target.root,
        "seed-volume-collision",
        `The worktree's ${service} service would use the same data volume (${physical}) as the source app on ${target.provider}.`,
        "Give the target a distinct `store:` or list just the mount path under `storage:` so Lando names the volume for each app. Create a new worktree from that revision.",
      );
    }
  }
  const used = new Set<string>();
  const pair = Effect.fnUntraced(function* <Store extends CheckpointStore>(store: Store) {
    const match = yield* seedTargetStore(target, store, targetStores);
    const { physical } = match;
    const key =
      physical === undefined ? JSON.stringify(["file", match.store]) : JSON.stringify(["volume", physical]);
    if (used.has(key))
      return yield* seedRefused(
        target.root,
        "duplicate-target",
        `Multiple source stores map to ${match.store}.`,
      );
    used.add(key);
    return { source: store, target: match };
  });
  if (fromCheckpoint !== undefined) {
    const checkpoint = yield* resolveCheckpoint(owner, fromCheckpoint);
    if (checkpoint.id !== fromCheckpoint)
      return yield* seedRefused(
        sourceRoot,
        "checkpoint-changed",
        "The original checkpoint ID no longer resolves to that checkpoint.",
      );
    if (checkpoint.dataName !== planDataId(source))
      return yield* seedRefused(
        sourceRoot,
        "checkpoint-data-name",
        "The checkpoint data name no longer matches the source plan.",
      );
    yield* requireCheckpointNotRetiring(checkpoint);
    const verifications = yield* Effect.forEach(
      checkpoint.members,
      Effect.fnUntraced(function* (member) {
        const match = checkpointMemberStore(sourceStores, member);
        if (match === undefined)
          return yield* seedRefused(
            sourceRoot,
            "checkpoint-store-unavailable",
            `Checkpoint member ${member.service}/${member.store} is no longer an eligible source store.`,
          );
        const matched = yield* pair({ ...match, service: member.service });
        const { metadata, verify } = yield* admitMemberOn(checkpoint, member.handle, (ref) =>
          runtime.selectNative(ref, member.store),
        );
        if (
          !matchesSeedMetadata(source, matched.source, metadata) ||
          !matchesSeedMetadata(target, matched.target, metadata)
        )
          return yield* seedRefused(
            target.root,
            "database-family-mismatch",
            `Checkpoint member ${member.service}/${member.store} must match the database service and family in both checkouts.`,
          );
        return verify.pipe(
          mapFailures((cause) =>
            cause instanceof ProviderUnavailableError &&
            cause.operation === "checkpoint-seed" &&
            cause.cause instanceof AppWorktreeError
              ? cause.cause
              : cause,
          ),
          Effect.map((snapshot) => ({ ...matched, snapshot })),
        );
      }),
    );
    const stores = yield* Effect.all(verifications);
    return { kind: "checkpoint", source, checkpoint, stores } satisfies SeedInput;
  }
  if (sourceStores.length === 0)
    return yield* seedRefused(sourceRoot, "no-seed-stores", "The source app has no eligible stores to seed.");
  const liveStores = sourceStores.filter((store): store is LiveSourceStore => store.kind !== "sqlite");
  if (liveStores.length !== sourceStores.length)
    return yield* seedRefused(
      sourceRoot,
      "sqlite-live-seed",
      "Live worktree seeding cannot copy declared SQLite files.",
      "For a declared SQLite file on the app's bind mount, run `lando checkpoint:create` in the source checkout, then run `lando worktree:create <name> --from-checkpoint <id>` there. The new worktree must declare the same service and file path on an ordinary app bind mount, and the destination file must not exist.",
    );
  const stores = yield* Effect.forEach(liveStores, (store) => pair<LiveSourceStore>(store));
  const databases = stores.filter(({ source }) => source.kind === "sql");
  if (databases.length > 0) {
    const participant = yield* sqlParticipant();
    for (const { source: from, target: to } of databases)
      yield* participant.validateSeedSource(
        { plan: source, service: from.service, store: from.store },
        { plan: target, service: to.service, store: to.store },
      );
  }
  return { kind: "live", source, stores } satisfies SeedInput;
});
