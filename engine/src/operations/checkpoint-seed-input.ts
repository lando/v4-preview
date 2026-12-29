import { resolveCheckpoint, verifyCheckpointMember } from "@lando/data-mover/checkpoints";
import type { AbsolutePath, AppCheckpointInfo, AppPlanBase, SnapshotInfo } from "@lando/sdk/schema";
import { planAppIdentity, planDataId } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { resolveDesiredAppTargetAtRoot, withResolvedCwd } from "../landofile/app-resolution.ts";
import { resolveAppIdentity } from "../planner/app-identity.ts";
import { appliedStateTarget } from "./applied-state-target.ts";
import { matchesSeedMetadata, seedRefused, seedTargetStore } from "./checkpoint-seed-selection.ts";
import {
  type CheckpointStore,
  checkpointMemberStore,
  checkpointStores,
  defaultCheckpointStores,
  sqlParticipant,
} from "./checkpoint-stores.ts";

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

export const loadSeedInput = Effect.fnUntraced(function* (input: {
  readonly sourceRoot: AbsolutePath;
  readonly target: AppPlanBase;
  readonly fromCheckpoint?: string;
}) {
  const { sourceRoot, target, fromCheckpoint } = input;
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
  const source = applied ?? (yield* resolveDesiredAppTargetAtRoot(sourceRoot, "available", "existing")).plan;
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
    const stores = yield* Effect.forEach(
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
        const snapshot = yield* verifyCheckpointMember(checkpoint, member.handle);
        if (snapshot.native !== undefined && snapshot.native.provider !== target.provider)
          return yield* seedRefused(
            target.root,
            "provider-mismatch",
            `Native snapshot for ${member.store} belongs to ${snapshot.native.provider}, not ${target.provider}.`,
          );
        if (
          !matchesSeedMetadata(source, matched.source, snapshot.metadata) ||
          !matchesSeedMetadata(target, matched.target, snapshot.metadata)
        )
          return yield* seedRefused(
            target.root,
            "database-family-mismatch",
            `Checkpoint member ${member.service}/${member.store} must match the database service and family in both checkouts.`,
          );
        return { ...matched, snapshot };
      }),
    );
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
