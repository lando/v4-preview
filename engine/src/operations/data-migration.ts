import { measureVolume, prepareSnapshotHelper } from "@lando/container-runtime/data-version-records";
import { volumeHoldersAdvice } from "@lando/container-runtime/ephemeral-data-helpers";
import { imageLookup } from "@lando/container-runtime/image-ensure";
import {
  prepareEphemeralPrivateFileMounts,
  preparedBindSource,
  preparedInlineSource,
} from "@lando/container-runtime/private-file-mounts";
import { observeWithinLimit, proveQuietVolume } from "@lando/container-runtime/quiet-volume";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { causeRemediation } from "@lando/sdk/command-result";
import {
  type ServiceDataMigrationError,
  type ServiceRestorePointError,
  VolumeOperationError,
} from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type ServiceDataMigration,
  type ServiceDataMigrationCommand,
  type ServiceName,
  type ServicePlan,
  compareDataSeries,
  mountTargetCovers,
  planDataId,
} from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import {
  type DataMover,
  type EphemeralBindMount,
  PluginRegistry,
  RuntimeProvider,
  type VolumeStagingMount,
} from "@lando/sdk/services";
import type { TaskTreeController } from "@lando/sdk/task-progress";
import { storeErrorRemediation } from "@lando/state-store";
import { recordDatabaseMigration } from "@lando/state-store/database-migration";
import { Clock, Effect, Option, Predicate, Result } from "effect";
import { readSettledVersion } from "../lifecycle/interrupted-restores.ts";
import { coordinatedVolume } from "../lifecycle/volume-coordination.ts";
import { planAdoptionReceipts } from "../lifecycle/volume-location.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { type MigrationProblem, migrationError } from "./data-migration-error.ts";
import { type OldImage, acquireOldImage } from "./data-migration-image.ts";
import { type MigrationReport, type MigrationStreamFailure, migrateData } from "./data-migration-stream.ts";
import { type DataUpgrade, dataMount } from "./data-version-types.ts";
import { databaseVolumeMount } from "./database-convergence/target.ts";
import { warnMigrationNotes } from "./upgrade-restore-remediation.ts";
import {
  type CaptureContext,
  STORAGE_RETRY,
  captureError,
  lockedBinding,
  quietVolumeError,
} from "./upgrade-snapshot-write.ts";
import { markUpgradeTeardown } from "./upgrade-teardown-boundary.ts";

export type MigratingUpgrade = DataUpgrade & { readonly migration: ServiceDataMigration };

export const isMigrating = (upgrade: DataUpgrade): upgrade is MigratingUpgrade =>
  upgrade.migration !== undefined;

/** What became of the data once its replacement may have begun, for a command that failed later. */
export const movedDataNotice = (
  { service, label, from, to }: DataUpgrade,
  phase: "committing" | "moved",
  restorePoint: string | undefined,
): string => {
  const kept =
    restorePoint === undefined ? "" : ` Restore point ${restorePoint} has the ${label} ${from} data.`;
  return phase === "moved"
    ? `${service} now has its data in ${label} ${to}, so Lando did not start its ${label} ${from} container again.${kept} Fix the reported error, then run \`lando start\`.`
    : `Lando left ${service} stopped because it could not confirm whether its volume was switched to ${label} ${to}.${kept} Run \`lando start\` to finish or undo that.`;
};

/**
 * Refuses what Lando cannot replace: data below the root of its volume, and any volume when the runtime
 * cannot mount the directory inside it where the new data is built.
 */
export const requireWholeVolume = Effect.fnUntraced(function* (
  context: Pick<CaptureContext, "plan" | "provider">,
  upgrade: MigratingUpgrade,
) {
  if (context.provider.capabilities.volumeSubpath !== true)
    return yield* migrationError(context.plan.name, upgrade, {
      reason: "staging-unsupported" satisfies MigrationProblem,
      problem:
        "the container runtime cannot mount a directory inside a volume, which Lando needs to build the new data beside the old.",
      remediation: `If you use Docker, upgrade to Docker Engine 26 or newer, and unset DOCKER_API_VERSION if it is set. To keep using the data as it is, select ${upgrade.label} ${upgrade.from} again.`,
    });
  const service = context.plan.services[upgrade.service];
  const mount = service === undefined ? undefined : dataMount(service, upgrade.target);
  if (mount?.subpath === undefined) return;
  return yield* migrationError(context.plan.name, upgrade, {
    reason: "volume-subpath" satisfies MigrationProblem,
    problem: `its data is in \`${mount.subpath}\` inside volume \`${mount.store}\`, and Lando can only replace a whole volume.`,
    remediation: `Select ${upgrade.label} ${upgrade.from} again, export the database with \`lando db:export\`, then import it into a service whose volume has no \`subpath\`.`,
  });
});

/** Gets the old server's image and the storage helper while nothing has stopped yet. */
export const prepareOldImage = Effect.fnUntraced(function* (
  context: CaptureContext,
  upgrade: MigratingUpgrade,
  version: string,
  announce: (body: string) => Effect.Effect<void>,
) {
  const desired = context.plan.services[upgrade.service];
  const found =
    desired === undefined
      ? Result.fail<readonly string[]>([])
      : yield* acquireOldImage({ provider: context.provider, upgrade, version, desired, announce });
  if (Result.isFailure(found)) {
    const tried = found.failure;
    return yield* migrationError(context.plan.name, upgrade, {
      reason: "old-image-unavailable" satisfies MigrationProblem,
      problem: `it needs ${upgrade.label} ${version} to read the data, and ${tried.length === 0 ? "Lando found no image that has it" : `none of these images has it or could be downloaded: ${tried.join(", ")}`}.`,
      remediation: "Check network access to the container registry, then retry.",
    });
  }
  yield* prepareSnapshotHelper(context.provider).pipe(
    Effect.catch((cause) =>
      Effect.fail(
        migrationError(context.plan.name, upgrade, {
          reason: "helper-image-unavailable" satisfies MigrationProblem,
          problem: "Lando's storage helper image could not be acquired.",
          remediation: "Check network access to the container registry, then retry.",
          cause,
        }),
      ),
    ),
  );
  return found.success;
});

const DATA_STATE = { committing: "unknown", moved: "moved" } as const;

const SPACE_REMEDIATION =
  "Free disk space where the container runtime keeps its images and volumes, then retry.";

const size = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} bytes`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
};

const DETAIL_LIMIT = 300;
const NOTE_LIMIT = 50;

/** Redaction comes first: it does not recognize a secret that was cut or respaced. */
const reportText = (text: string, detail: string, redactor: Redactor): string => {
  const shown = redactor.redactString(detail).replaceAll(/\s+/gu, " ").slice(0, DETAIL_LIMIT);
  return text.replaceAll("{detail}", () => shown);
};

const streamFailureText = (
  upgrade: MigratingUpgrade,
  failure: MigrationStreamFailure,
  redactor: Redactor,
): { readonly problem: string; readonly remediation: string; readonly reason: string } => {
  const { label, from, to, migration } = upgrade;
  const { side, reason, exitCode, cause } = failure;
  const known =
    reason !== undefined && Object.hasOwn(migration.reasons, reason.code)
      ? migration.reasons[reason.code]
      : undefined;
  if (failure.outOfSpace)
    return {
      problem: "the disk filled up while copying.",
      remediation: SPACE_REMEDIATION,
      reason: "no-disk-space" satisfies MigrationProblem,
    };
  if (reason !== undefined && known !== undefined) {
    const fill = (text: string) => reportText(text, reason.detail, redactor);
    return { problem: fill(known.message), remediation: fill(known.remediation), reason: reason.code };
  }
  const step = side === "dump" ? `reading the ${label} ${from} data` : `loading the data into ${label} ${to}`;
  const said =
    failure.stderr.trim() ||
    (Predicate.hasProperty(cause, "message") && Predicate.isString(cause.message) ? cause.message : "");
  const last = redactor.redactString(said).split("\n").at(-1)?.slice(-500);
  return {
    problem: `${step} failed${exitCode === undefined || exitCode === 0 ? " before it finished" : ` (exit ${exitCode})`}${last ? `: ${last.replace(/[.\s]*$/u, "")}` : ""}.`,
    remediation: `Fix the reported problem and retry, or select ${label} ${from} again to keep using the data as it is.`,
    reason: (side === "dump" ? "data-read-failed" : "data-write-failed") satisfies MigrationProblem,
  };
};

/** The image command is known only after a build. Keep it out of the saved plan. */
const migrationForImage = Effect.fnUntraced(function* (
  provider: PreparedRuntimeProvider,
  service: ServicePlan,
  image: string,
  migration: ServiceDataMigration,
) {
  if (
    service.command !== undefined ||
    service.entrypoint !== undefined ||
    service.serviceTypeId === undefined
  )
    return migration;
  const plugins = yield* Effect.serviceOption(PluginRegistry);
  if (Option.isNone(plugins)) return migration;
  const type = yield* plugins.value.loadServiceType(service.serviceTypeId);
  if (type.migrationForImageCommand === undefined) return migration;
  const found = yield* provider.findArtifact({ ...imageLookup(service, image), readCommand: true });
  return found?.command === undefined
    ? migration
    : (type.migrationForImageCommand(found.command) ?? migration);
});

/**
 * The files a command asks for that the service mounts from the host, itself or as part of a directory,
 * until the scope closes. A directory around the data is left out: the new data is written there.
 */
const commandBinds = Effect.fnUntraced(function* (
  provider: PreparedRuntimeProvider,
  plan: AppPlanBase,
  service: ServicePlan,
  { mounts: paths = [] }: ServiceDataMigrationCommand,
  data: string,
) {
  const mounts = service.mounts.filter(
    ({ type, target }) =>
      (type === "bind" || type === "inline") &&
      !mountTargetCovers(target, data) &&
      paths.some((path) => mountTargetCovers(target, path)),
  );
  if (mounts.length === 0) return [];
  const prepared = yield* prepareEphemeralPrivateFileMounts(
    { ...plan, services: { ...plan.services, [service.name]: { ...service, mounts } } },
    service.name,
    { providerId: provider.id, remediation: "Run `lando doctor`, then retry.", env: {} },
  );
  return (prepared.services[service.name]?.mounts ?? []).flatMap((mount): EphemeralBindMount[] => {
    switch (mount.type) {
      case "bind":
        return [{ source: preparedBindSource(mount), target: mount.target, readOnly: true }];
      case "inline":
        return [{ source: preparedInlineSource(mount), target: mount.target, readOnly: true }];
      case "volume":
      case "tmpfs":
        return [];
      default:
        return mount satisfies never;
    }
  });
});

export interface MigrateDatabaseInput {
  readonly upgrade: MigratingUpgrade;
  /** As the service will run, with its built image and lowered environment. */
  readonly service: ServicePlan;
  readonly oldImage: OldImage | undefined;
  readonly mover: DataMover["Service"];
  readonly announce: (body: string) => Effect.Effect<void>;
  readonly progress: Pick<TaskTreeController, "detail">;
}

/**
 * Moves one database's data to the version its service is about to run: the old server dumps it, the
 * new one loads it into a fresh directory, and that directory replaces the volume's contents in one
 * publication. Runs under the volume's exclusive lock with the old container stopped. Every failure
 * before the last check leaves the volume as it was.
 */
export const migrateDatabase = Effect.fn("AppActivation.migrateDatabase")(function* (
  context: CaptureContext,
  input: MigrateDatabaseInput,
) {
  const { plan, desiredPlan, provider, stateStore, returning, moves } = context;
  const { service, mover, announce, progress } = input;
  let { upgrade } = input;
  const fail = (reason: MigrationProblem, problem: string, remediation: string, cause?: unknown) =>
    Effect.fail(migrationError(context.plan.name, upgrade, { reason, problem, remediation, cause }));
  const volumePlan = upgrade.appliedPlan ?? plan;
  const mount = databaseVolumeMount(desiredPlan, service);
  const store = volumePlan.stores.find(({ name }) => name === upgrade.store);
  const locked = yield* coordinatedVolume(volumePlan, upgrade.store);
  const contract = service.dataVersion;
  const image = service.artifact?.kind === "ref" ? service.artifact.ref : undefined;
  if (
    mount === undefined ||
    mount.store !== upgrade.store ||
    store === undefined ||
    locked === undefined ||
    contract?.series === undefined ||
    image === undefined
  )
    return yield* captureError(plan.name, upgrade, {
      problem: "the provider could not prove the database storage.",
      retry: STORAGE_RETRY,
    });
  const expected = yield* lockedBinding(plan.name, upgrade, locked);
  const target = { app: volumePlan.id, service: upgrade.service, plan: volumePlan };
  const runtime = yield* observeWithinLimit(provider.inspect(target), {
    providerId: provider.id,
    what: "the database container",
  }).pipe(
    Effect.catch((cause) =>
      fail(
        "container-unobserved",
        "the old database container could not be observed.",
        "Run `lando doctor` to check the container runtime, then retry.",
        cause,
      ),
    ),
  );
  const { containerId, imageIdentity } = runtime;
  const proof = yield* proveQuietVolume({
    provider,
    plan: volumePlan,
    service: upgrade.service,
    store,
    expected,
    purpose: "replace",
    ...(runtime.status !== "absent" && containerId !== undefined && imageIdentity !== undefined
      ? {
          occupant: { kind: "stopped-container", containerId, imageIdentity, target: upgrade.target },
        }
      : {
          occupant: { kind: "none", proven: context.proven.get(upgrade.service) },
          adoptionReceipts: (locator) => planAdoptionReceipts(volumePlan, store, locator, provider.id),
        }),
  });
  if (proof.kind !== "quiet") return yield* quietVolumeError(plan.name, upgrade, proof);
  const read = yield* readSettledVersion(
    { provider, stateStore, returning, plans: [desiredPlan, volumePlan] },
    {
      plan: volumePlan,
      mount,
      contract,
      ref: proof.ref,
      coordinationKey: proof.identity.coordinationKey,
    },
  );
  const { depth } = contract.series;
  if (read.kind !== "verified")
    return yield* fail(
      "data-version-unknown",
      `the data does not show which version it is${read.kind === "unavailable" ? ` (${read.reason})` : ""}.`,
      `Select ${upgrade.label} ${upgrade.from} again and check that the database starts, then retry.`,
    );
  // Finishing an interrupted move can have brought the new data in after the version was judged.
  if (compareDataSeries(read.version, upgrade.to, depth) === 0) return;
  let { oldImage } = input;
  if (oldImage === undefined || compareDataSeries(read.version, oldImage.version, depth) !== 0) {
    upgrade = { ...upgrade, from: read.version };
    oldImage = yield* prepareOldImage(context, upgrade, read.version, announce);
  }
  const space = yield* measureVolume({ provider, plan: volumePlan, mount });
  if (space !== undefined && space.available < space.used)
    return yield* fail(
      "no-disk-space",
      `the data takes ${size(space.used)}, and only ${size(space.available)} of disk space is free for the copy.`,
      SPACE_REMEDIATION,
    );
  const { dump, load } = yield* migrationForImage(provider, service, image, upgrade.migration).pipe(
    Effect.catch((cause) =>
      fail(
        "data-write-failed",
        "the new server's startup settings could not be read.",
        "Check the service image and retry.",
        cause,
      ),
    ),
  );
  const redaction = yield* Effect.serviceOption(RedactionService);
  // Reads registrations live. The runtime registers each command's secrets when it starts.
  const redactor = Option.isSome(redaction)
    ? yield* redaction.value.forProfile("secrets")
    : createStandaloneRedactor("secrets");

  const { label, from, to } = upgrade;
  const sentences = upgrade.migration.notes ?? {};
  const notes = new Map<string, MigrationReport>();
  const onNote = (note: MigrationReport) => {
    if (Object.hasOwn(sentences, note.code) && notes.size < NOTE_LIMIT)
      notes.set(`${note.code} ${note.detail}`, note);
  };
  let dumped = 0;
  let reportedAt = yield* Clock.currentTimeMillis;
  const detail = (text: string) => progress.detail(upgrade.service, "stdout", text);
  const report = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now - reportedAt < 1000 || dumped < 1024 * 1024) return;
    reportedAt = now;
    yield* detail(
      `Read ${size(dumped)} from ${label} ${from}${space === undefined ? "" : ` (${size(space.used)} on disk)`}`,
    );
  });
  yield* recordDatabaseMigration(stateStore, proof.identity).pipe(
    Effect.catch((cause) =>
      fail(
        "migration-record-failed",
        "Lando could not record that it is about to copy the data.",
        storeErrorRemediation(
          cause,
          "Check permissions and free space in Lando's data directory, then retry.",
        ),
        cause,
      ),
    ),
  );
  const binds = (command: ServiceDataMigrationCommand) =>
    commandBinds(provider, desiredPlan, service, command, upgrade.target).pipe(
      Effect.catchTag("ServiceStartError", (cause) =>
        fail("mounted-file-unavailable", cause.message, cause.remediation, cause),
      ),
    );
  const fill = Effect.fnUntraced(function* (staging: VolumeStagingMount) {
    yield* migrateData({
      provider,
      plan: { dump: volumePlan, load: desiredPlan },
      mount,
      staging: { ...staging, target: mount.target },
      migration: { ...upgrade.migration, dump, load },
      image: { dump: oldImage.ref, load: image },
      env: { LANDO_DATA_DIR: upgrade.target, LANDO_DATA_FROM: from, LANDO_DATA_TO: to },
      binds: { dump: yield* binds(dump), load: yield* binds(load) },
      onDumped: (bytes) =>
        Effect.suspend(() => {
          dumped += bytes;
          return report;
        }),
      // Building indexes can take longer than the copy, and moves no data that would show progress.
      onDumpEnd: Effect.suspend(() =>
        detail(`Read all data from ${label} ${from}. ${label} ${to} is loading it.`),
      ),
      onNote,
    });
  });
  const beforeCommit = Effect.gen(function* () {
    const still = yield* proof.recheck;
    if (still.kind !== "quiet") return yield* quietVolumeError(plan.name, upgrade, still);
  });
  const onCommitting = Effect.suspend(() => {
    moves.set(upgrade.service, { phase: "committing", upgrade });
    return markUpgradeTeardown(volumePlan.id);
  });
  yield* Effect.scoped(
    mover.upgradeVolume(proof.ref, fill, {
      expectedGeneration: proof.identity.generation,
      beforeCommit,
      onCommitting,
      onCommit: () => {
        moves.set(upgrade.service, { phase: "moved", upgrade });
      },
    }),
  ).pipe(
    Effect.provideService(RuntimeProvider, provider),
    Effect.catch((cause): Effect.Effect<never, ServiceRestorePointError | ServiceDataMigrationError> => {
      if (cause._tag === "ServiceRestorePointError" || cause._tag === "ServiceDataMigrationError")
        return Effect.fail(cause);
      const phase = moves.get(upgrade.service)?.phase;
      const dataState = phase === undefined ? "unchanged" : DATA_STATE[phase];
      const text =
        cause._tag === "MigrationStreamFailure"
          ? {
              ...streamFailureText(upgrade, cause, redactor),
              cause: { stderr: redactor.redactString(cause.stderr), cause: cause.cause },
            }
          : {
              cause,
              reason: "replace-failed" satisfies MigrationProblem,
              problem: `the copy could not be put in place. ${cause.message}`,
              remediation: causeRemediation(cause) ?? "Run `lando doctor` to check the container runtime.",
            };
      return Effect.fail(
        migrationError(plan.name, upgrade, {
          ...text,
          dataState,
          restorePoint: context.handles.get(upgrade.service)?.id,
        }),
      );
    }),
    // The notes describe the data now in place, so a later failure or Ctrl-C must not lose them.
    Effect.ensuring(
      Effect.suspend(() =>
        moves.get(upgrade.service)?.phase === "moved" && notes.size > 0
          ? warnMigrationNotes({
              upgrade,
              notes: [
                ...new Set(
                  [...notes.values()].map(({ code, detail }) =>
                    reportText(sentences[code] ?? "", detail, redactor),
                  ),
                ),
              ],
              restorePoint: context.handles.get(upgrade.service)?.id,
            }).pipe(Effect.ignore)
          : Effect.void,
      ),
    ),
  );
});

/**
 * Removes what a killed migration left on a volume, and refuses to start the database while a helper
 * still has the data open: two servers on one data directory destroy it.
 */
export const requireNoMigrationHelper = Effect.fnUntraced(function* (
  provider: PreparedRuntimeProvider,
  plan: AppPlanBase,
  service: ServiceName,
  storeName: string,
) {
  const scope = plan.stores.find(({ name }) => name === storeName)?.scope;
  const holders = yield* provider.volumeHolders(
    { app: planDataId(plan), store: storeName, ...(scope === undefined ? {} : { scope }) },
    { reclaimStaleHelpers: true },
  );
  const helpers = holders.filter(({ helper, idle }) => helper === true && idle !== true);
  if (helpers.length === 0) return;
  const { reason, remediation } = volumeHoldersAdvice(helpers, "retry");
  return yield* new VolumeOperationError({
    providerId: provider.id,
    operation: "startAfterMigration",
    store: storeName,
    message: `Lando did not start ${service}: ${reason}.`,
    remediation,
    inUseBy: helpers.map(({ name }) => name),
    details: { reason: "migration-helper-running" },
  });
});
