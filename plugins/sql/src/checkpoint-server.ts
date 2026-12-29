import { sameImageId } from "@lando/container-runtime/image-pull";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import type { SnapshotParticipant, SnapshotParticipantRestore } from "@lando/sdk/plugins";
import { PortablePath, isIdleRunStatus, planAppIdentity, snapshotHandle } from "@lando/sdk/schema";
import { DataMover, RuntimeProvider, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { recordDatabaseMigration } from "@lando/state-store/database-migration";
import { Effect } from "effect";
import { desiredCheckpointServer } from "./checkpoint-desired.ts";
import { observeCheckpointRecoveryVersion } from "./checkpoint-recovery-observation.ts";
import type { SqlCheckpointMember } from "./checkpoint-target.ts";
import { matchesCheckpointSeries } from "./checkpoint-version.ts";
import { planRestoreResume, planSeriesRestore, restoresAppliedSeries } from "./restore-data-series.ts";
import { databaseVolumeError, makeDatabaseVolumeDeps } from "./retained-target.ts";
import { requireRestoreVolumeIdentity } from "./snapshot-compatibility.ts";
import { requireExclusiveRestoreVolume, volumeRefForMount } from "./volume-target.ts";

const serverMember = Effect.fn("Sql.checkpointServerMember")(function* (
  input: SnapshotParticipantRestore,
  member: SqlCheckpointMember,
) {
  const { snapshot, plan, service } = input;
  const provider = yield* RuntimeProvider;
  const owner = planAppIdentity(plan);
  const volume = volumeRefForMount(member.sqlPlan, member.store);
  const selector = { app: plan.id, service, plan };
  const metadata = snapshot.metadata;
  const refuse = (reason: string) =>
    new SqlRecoveryUnavailableError({
      message: `Cannot use database checkpoint member ${snapshot.id} for ${service}.`,
      service,
      reason,
      remediation: "Use a checkpoint of a compatible database, or move the data with a logical dump.",
    });
  if (
    metadata?.family !== member.target.family ||
    metadata.service !== service ||
    metadata.path !== undefined ||
    snapshot.owner.ownerKey !== owner.ownerKey ||
    snapshot.owner.appRoot !== owner.appRoot
  )
    return yield* refuse("Snapshot owner, service, or database family does not match the operation.");
  yield* requireExclusiveRestoreVolume(member.sqlPlan, member.plannedService, member.mount);
  const runtime = yield* provider.inspect(selector);
  const desired = yield* desiredCheckpointServer(input, member, runtime.imageIdentity);
  const compatibleSeries = matchesCheckpointSeries(metadata, desired.contract);
  if (!compatibleSeries && desired.contract?.series?.image !== undefined) {
    // An unverified disk label can only fall back to an independently recorded server version.
    const { dataVersion, ...server } = metadata;
    if (dataVersion?.source !== "applied-plan" || !matchesCheckpointSeries(server, desired.contract))
      return yield* new SqlRecoveryUnavailableError({
        service,
        message: `Cannot restore the checkpoint into ${service} on ${desired.contract.label} ${desired.contract.series.image}.`,
        reason: "The checkpoint's data series does not match the image selected by the Landofile.",
        remediation:
          "Select the checkpoint's database version in the Landofile, or move the data with a logical dump.",
      });
  }
  const sameImage =
    runtime.containerId !== undefined &&
    metadata.version !== undefined &&
    metadata.imageIdentity !== undefined &&
    runtime.imageIdentity !== undefined &&
    desired.imageId !== undefined &&
    sameImageId(metadata.imageIdentity, runtime.imageIdentity) &&
    sameImageId(metadata.imageIdentity, desired.imageId);
  if (!compatibleSeries && !sameImage)
    return yield* refuse("The checkpoint and target do not prove compatible database data series.");
  const running = runtime.status === "running";
  const observed = running
    ? yield* observeCheckpointRecoveryVersion({ ...input, runtime }, member, "pre-restore")
    : undefined;
  if (running && !compatibleSeries && observed?.version !== metadata.version)
    return yield* refuse("The checkpoint requires the same database version and immutable image.");
  // The exact-image fallback alone does not prove the applied data series.
  let needsMigrationRecord = member.plannedService.dataVersion?.series !== undefined;
  if (compatibleSeries) {
    const match = yield* planSeriesRestore({
      source: snapshot,
      service: member.plannedService,
      desiredDataVersion: () => Effect.succeed(desired.contract),
      desiredImageRef: () => Effect.succeed(desired.ref),
      anySeries: false,
      versionKey: desired.ref === undefined ? "build" : "image",
    });
    if (match.kind === "series") {
      needsMigrationRecord = !restoresAppliedSeries(match.plan);
      const check = {
        source: snapshot,
        service,
        family: member.target.family,
        plan: match.plan,
      };
      // A resumable holder must not mask an older desired patch until the stopped restore.
      yield* planRestoreResume({ ...check, running: false, runningVersion: undefined });
      if (running && !(yield* planRestoreResume({ ...check, running, runningVersion: observed?.version })))
        return yield* refuse("The running database cannot safely reopen the checkpoint's data.");
    }
  }
  return { provider, volume, runtime, refuse, needsMigrationRecord, observed };
});

export const validateCheckpointServer = Effect.fn("Sql.validateCheckpointServer")(function* (
  input: SnapshotParticipantRestore,
  member: SqlCheckpointMember,
) {
  const { provider, volume, runtime, observed } = yield* serverMember(input, member);
  const current = yield* provider.locateVolume(volume);
  yield* requireRestoreVolumeIdentity({
    source: input.snapshot,
    service: input.service,
    volumeInstanceId: current.identity?.generation,
    volume,
  });
  if (current.identity?.ownerRoot !== planAppIdentity(input.plan).appRoot)
    return yield* new SqlRecoveryUnavailableError({
      message: `Cannot prove the owner of ${volume.store}.`,
      service: input.service,
      reason: "The located volume does not belong to this checkout.",
      remediation: "Inspect the selected provider and the original volume before retrying.",
    });
  return { runtime, observed };
});

export const restoreCheckpointServer = Effect.fn("Sql.restoreCheckpointServer")(function* (
  input: Parameters<SnapshotParticipant["restore"]>[0],
  member: SqlCheckpointMember,
) {
  const { provider, volume, runtime, refuse, needsMigrationRecord } = yield* serverMember(input, member);
  const { plan, service } = input;
  const mover = yield* DataMover;
  const current = yield* provider.locateVolume(volume);
  const identity = current.identity;
  if (identity === undefined || identity.ownerRoot !== planAppIdentity(plan).appRoot)
    return yield* refuse("The original database volume is no longer present.");
  yield* requireRestoreVolumeIdentity({
    source: input.snapshot,
    service,
    volumeInstanceId: identity.generation,
    volume,
  });
  const registry = yield* RuntimeProviderRegistry;
  const stateStore = yield* StateStore;
  const deps = makeDatabaseVolumeDeps({ provider, registry, plan });
  if (!isIdleRunStatus(runtime.status))
    return yield* refuse("The database service must be stopped before replacing its data.");
  const occupant =
    runtime.containerId === undefined
      ? { kind: "none" as const }
      : runtime.imageIdentity === undefined
        ? yield* refuse("The stopped database container has no verified image identity.")
        : {
            kind: "stopped-container" as const,
            containerId: runtime.containerId,
            imageIdentity: runtime.imageIdentity,
            target: PortablePath.make(member.mount.target),
          };
  const proof = yield* deps.proveQuiet({
    service,
    store: member.store,
    expected: identity,
    occupant,
    purpose: "replace",
  });
  if (proof.kind !== "quiet") {
    return yield* proof.kind === "absent"
      ? refuse("The volume is absent.")
      : databaseVolumeError(service, proof);
  }
  yield* mover.restore(snapshotHandle(input.snapshot), volume, {
    beforeCommit: Effect.gen(function* () {
      const verified = yield* proof.recheck;
      if (verified.kind !== "quiet")
        return yield* verified.kind === "absent"
          ? refuse("The volume disappeared before restore.")
          : databaseVolumeError(service, verified);
      yield* input.verifyQuiet;
      if (needsMigrationRecord) yield* recordDatabaseMigration(stateStore, identity);
      yield* input.beforeCommit;
    }),
    onCommit: input.onCommit,
  });
}, Effect.scoped);
