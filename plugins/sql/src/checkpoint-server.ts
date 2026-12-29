import { isProducedArtifact, sourceImagePull } from "@lando/container-runtime/image-ensure";
import { sameImageId } from "@lando/container-runtime/image-pull";
import { seriesOfVersion } from "@lando/container-runtime/snapshot-data-series";
import { mapFailures } from "@lando/sdk/command-result";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import type { SnapshotParticipant, SnapshotParticipantRestore } from "@lando/sdk/plugins";
import {
  PortablePath,
  compareDataSeries,
  isIdleRunStatus,
  planAppIdentity,
  snapshotHandle,
  stampDataVersionImage,
} from "@lando/sdk/schema";
import { DataMover, RuntimeProvider, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { recordDatabaseMigration } from "@lando/state-store/database-migration";
import { Effect } from "effect";
import { desiredCheckpointServer } from "./checkpoint-desired.ts";
import { observeCheckpointRecoveryVersion } from "./checkpoint-recovery-observation.ts";
import { type SqlCheckpointMember, checkpointSqlFailure } from "./checkpoint-target.ts";
import { matchesCheckpointSeries } from "./checkpoint-version.ts";
import { parseObservedVersion } from "./families.ts";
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
  const selected = plan.services[service];
  const metadata = snapshot.metadata;
  const refuse = (reason: string) =>
    new SqlRecoveryUnavailableError({
      message: `Cannot use database checkpoint member ${snapshot.id} for ${service}.`,
      service,
      reason,
      remediation: "Use a checkpoint of a compatible database, or move the data with a logical dump.",
    });
  if (
    selected === undefined ||
    metadata?.family !== member.target.family ||
    metadata.service !== service ||
    metadata.path !== undefined ||
    (input.seed
      ? snapshot.owner.ownerKey === owner.ownerKey || snapshot.owner.appRoot === owner.appRoot
      : snapshot.owner.ownerKey !== owner.ownerKey || snapshot.owner.appRoot !== owner.appRoot)
  )
    return yield* refuse("Snapshot owner, service, or database family does not match the operation.");
  yield* requireExclusiveRestoreVolume(member.sqlPlan, member.plannedService, member.mount);
  if (input.seed) {
    const image = selected.artifact?.kind === "ref" ? selected.artifact.ref : undefined;
    const contract = selected.dataVersion;
    const seedRefusal = () =>
      refuse("Seeding requires the source's observed server version and the same immutable database image.");
    const sourceImage = metadata.imageIdentity;
    if (
      image === undefined ||
      sourceImage === undefined ||
      !/^(?:sha256:)?[0-9a-f]{64}$/u.test(sourceImage) ||
      metadata.version === undefined ||
      parseObservedVersion(member.target.family, metadata.version) === undefined
    )
      return yield* seedRefusal();
    const policy = selected.pullPolicy === "never" || isProducedArtifact(selected) ? "never" : "missing";
    const targetImage = yield* provider
      .pullArtifact(sourceImagePull(selected, image, policy))
      .pipe(mapFailures((cause) => checkpointSqlFailure(service, cause)));
    if (targetImage.imageId === undefined || !sameImageId(sourceImage, targetImage.imageId))
      return yield* seedRefusal();
    const stamped = contract === undefined ? undefined : stampDataVersionImage(contract, targetImage);
    const series = stamped?.series;
    if (
      series !== undefined &&
      (!matchesCheckpointSeries(metadata, stamped) ||
        series.image === undefined ||
        compareDataSeries(
          seriesOfVersion(metadata.version, series.depth) ?? "",
          series.image,
          series.depth,
        ) !== 0)
    )
      return yield* refuse("Seeding requires a compatible observed database data series.");
    return { kind: "seed", volume } as const;
  }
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
  return { kind: "sql", provider, volume, runtime, refuse, needsMigrationRecord, observed } as const;
});

export const validateCheckpointServer = Effect.fn("Sql.validateCheckpointServer")(function* (
  input: SnapshotParticipantRestore,
  member: SqlCheckpointMember,
) {
  const admission = yield* serverMember(input, member);
  if (admission.kind === "seed") return { kind: "seed" } as const;
  const { provider, volume, runtime, observed } = admission;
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
  return { kind: "sql", runtime, observed } as const;
});

export const restoreCheckpointServer = Effect.fn("Sql.restoreCheckpointServer")(function* (
  input: Parameters<SnapshotParticipant["restore"]>[0],
  member: SqlCheckpointMember,
) {
  const admission = yield* serverMember(input, member);
  const { plan, service } = input;
  const mover = yield* DataMover;
  if (admission.kind === "seed") {
    // The engine wraps this mover call in manifest- and generation-bound seed admission.
    return yield* mover.restore(snapshotHandle(input.snapshot), admission.volume, {
      mode: "seed",
      beforeCommit: input.verifyQuiet.pipe(Effect.andThen(input.beforeCommit)),
      onCommit: input.onCommit,
    });
  }
  const { provider, volume, runtime, refuse, needsMigrationRecord } = admission;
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
