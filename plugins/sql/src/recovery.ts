import { isProviderError } from "@lando/redaction/provider-error";
import { mapFailures } from "@lando/sdk/command-result";
import {
  DataTransferError,
  SqlCommandFailedError,
  SqlDumpIncompatibleError,
  SqlRecoveryOperationError,
} from "@lando/sdk/errors";
import { commandWarningEvent } from "@lando/sdk/events";
import { SnapshotId, type SnapshotMetadata } from "@lando/sdk/schema";
import { DateTime, Effect, Option, absurd } from "effect";

import { normalizeCommandFailure } from "./command-failure.ts";
import type { SqlPublisher } from "./progress.ts";
import { resolveLockedPhysicalTarget } from "./recovery-adoption.ts";
import {
  type QuietDatabaseVolume,
  type SqlPhysicalContextInput,
  type SqlRecoveryContext,
  resolvePhysicalContext,
  resolvePhysicalTarget,
} from "./recovery-target.ts";
import { DEFAULT_SNAPSHOT_KEEP_LATEST } from "./snapshot-retention.ts";
import { restartOnFailure } from "./stopped-database.ts";

export type { SqlRecoveryContext, SqlRecoveryDeps } from "./recovery-target.ts";

type SqlPhysicalOperation<A, E> = SqlPhysicalContextInput & {
  readonly reason: Exclude<SnapshotMetadata["recoveryReason"], "seed" | "upgrade">;
  readonly resumeAfterSnapshot: boolean;
  readonly prepareResume?: Effect.Effect<void, unknown>;
  readonly publish: SqlPublisher;
  /** Snapshots retention must keep besides the one this operation takes, such as a restore source. */
  readonly retainSnapshotIds?: ReadonlyArray<string>;
  readonly body: (
    context: SqlRecoveryContext,
    recoveryId: string,
    quiet: QuietDatabaseVolume,
  ) => Effect.Effect<A, E>;
};

export const withPhysicalVolumeLock = <A, E>(
  input: SqlPhysicalContextInput & {
    readonly publish: SqlPublisher;
    readonly body: (context: SqlRecoveryContext) => Effect.Effect<A, E>;
  },
): Effect.Effect<A, E | unknown> =>
  resolvePhysicalTarget(input).pipe(
    Effect.flatMap((target) =>
      input.deps.withVolumeLock(
        {
          key: target.coordinationKey,
          name: target._tag === "legacy" ? target.volume.ref.store : target.identity.nativeName,
        },
        Effect.gen(function* () {
          const context = yield* resolvePhysicalContext(
            input,
            yield* resolveLockedPhysicalTarget(input, target),
          );
          return yield* input.body(context).pipe(
            restartOnFailure({
              service: input.serviceName,
              context,
              restore: input.restore,
              publish: input.publish,
            }),
          );
        }),
      ),
    ),
  );

/** The version the stopped database's own files record, when they can be read. */
const readVersionOnDisk = Effect.fnUntraced(function* (
  input: SqlPhysicalContextInput,
  context: SqlRecoveryContext,
): Effect.fn.Return<string | undefined> {
  const contract = input.restore?.kind === "series" ? input.restore.plan.contract : undefined;
  if (contract === undefined || input.deps.readOfflineSeries === undefined) return undefined;
  const read = yield* input.deps.readOfflineSeries({
    service: input.serviceName,
    store: context.volume.store,
    target: context.mountTarget,
    contract,
  });
  return read.kind === "verified" ? read.version : undefined;
});

const undoSeries = (
  input: SqlPhysicalContextInput,
  context: SqlRecoveryContext,
  onDisk: string | undefined,
): SnapshotMetadata["dataVersion"] => {
  if (input.restore?.kind !== "series") return context.metadata.dataVersion;
  const { contract, appliedDataVersion } = input.restore.plan;
  if (onDisk !== undefined) return { label: contract.label, series: onDisk, source: "record" };
  // The version the running server reported is better evidence than the plan it was started from.
  return context.metadata.version === undefined ? appliedDataVersion : undefined;
};

const undoSnapshotMetadata = (input: {
  readonly context: SqlRecoveryContext;
  readonly reason: Exclude<SnapshotMetadata["recoveryReason"], "seed" | "upgrade">;
  readonly undoDataVersion: SnapshotMetadata["dataVersion"];
}): SnapshotMetadata => {
  const { context, reason, undoDataVersion } = input;
  if (context.metadata.capture === "offline-volume") {
    return {
      capture: "offline-volume",
      service: context.metadata.service,
      volumeInstanceId: context.metadata.volumeInstanceId,
      family: context.metadata.family,
      ...(undoDataVersion === undefined ? {} : { dataVersion: undoDataVersion }),
      recoveryReason: "restore",
    };
  }
  if (context.metadata.imageIdentity !== undefined) {
    return {
      service: context.metadata.service,
      volumeInstanceId: context.metadata.volumeInstanceId,
      family: context.metadata.family,
      imageIdentity: context.metadata.imageIdentity,
      ...(context.metadata.version === undefined ? {} : { version: context.metadata.version }),
      ...(undoDataVersion === undefined ? {} : { dataVersion: undoDataVersion }),
      recoveryReason: reason,
    };
  }
  return { ...context.metadata, recoveryReason: reason };
};

export const runPhysicalOperation = <A, E>(
  input: SqlPhysicalOperation<A, E>,
): Effect.Effect<
  {
    readonly result: A;
    readonly recoverySnapshotId: string;
    readonly undoMetadata: SnapshotMetadata;
  },
  unknown
> =>
  withPhysicalVolumeLock({
    deps: input.deps,
    plan: input.plan,
    planSource: input.planSource,
    providerId: input.providerId,
    service: input.service,
    serviceName: input.serviceName,
    family: input.family,
    ...(input.observeVersion === undefined ? {} : { observeVersion: input.observeVersion }),
    ...(input.label === undefined ? {} : { label: input.label }),
    ...(input.format === undefined ? {} : { format: input.format }),
    ...(input.preflight === undefined ? {} : { preflight: input.preflight }),
    ...(input.restore === undefined ? {} : { restore: input.restore }),
    adoptLegacy: true,
    publish: input.publish,
    body: Effect.fn("Sql.snapshot")(function* (context: SqlRecoveryContext) {
      if (input.preflight !== undefined) yield* input.preflight(context);
      if (context.runtime.kind === "container" && context.runtime.running) {
        if (input.prepareResume !== undefined) yield* input.prepareResume;
        yield* context.runtime.suspend;
      }
      const quiet = yield* context.proveQuiet(input.restore === undefined ? "read" : "replace");
      const undoDataVersion = undoSeries(input, context, yield* readVersionOnDisk(input, context));
      yield* quiet.confirm;
      const metadata = undoSnapshotMetadata({ context, reason: input.reason, undoDataVersion });
      const recovery = yield* input.deps.snapshot(context.volume, {
        ...(input.format === undefined ? {} : { format: input.format }),
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(context.owner.repoGroupKey === undefined ? {} : { repoGroupKey: context.owner.repoGroupKey }),
        metadata,
      });
      const result = yield* Effect.gen(function* () {
        if (input.resumeAfterSnapshot && context.runtime.kind === "container" && context.runtime.running) {
          yield* context.runtime.resume;
        }
        return yield* input.body(context, recovery.id, quiet);
      }).pipe(
        mapFailures((cause) => {
          const normalized = normalizeCommandFailure(cause);
          if (Option.isSome(normalized)) {
            const failure = normalized.value;
            switch (failure._tag) {
              case "SqlCommandFailedError":
                return new SqlCommandFailedError({
                  message: failure.message,
                  service: failure.service,
                  command: failure.command,
                  exitCode: failure.exitCode,
                  reason: failure.reason,
                  stderrTail: failure.stderrTail,
                  ...(failure.cause === undefined ? {} : { cause: failure.cause }),
                  recoverySnapshotId: recovery.id,
                  remediation: `${failure.remediation} Use lando db:restore ${recovery.id} after resolving the failure if recovery is needed.`,
                });
              case "DataTransferError":
                return new DataTransferError({
                  message: failure.message,
                  fromEndpoint: failure.fromEndpoint,
                  toEndpoint: failure.toEndpoint,
                  operation: failure.operation,
                  exitCode: failure.exitCode,
                  reason: failure.reason,
                  stderrTail: failure.stderrTail,
                  recoverySnapshotId: recovery.id,
                  remediation: `${failure.remediation ?? "Resolve the command failure."} Use lando db:restore ${recovery.id} after resolving the failure if recovery is needed.`,
                  ...(failure.cause === undefined ? {} : { cause: failure.cause }),
                });
              case "SqlDumpIncompatibleError":
                return new SqlDumpIncompatibleError({
                  message: failure.message,
                  service: failure.service,
                  feature: failure.feature,
                  missing: failure.missing,
                  reason: failure.reason,
                  exitCode: failure.exitCode,
                  stderrTail: failure.stderrTail,
                  recoverySnapshotId: recovery.id,
                  remediation: `First run \`lando db:restore ${recovery.id} --service ${input.serviceName}\` to return to the data from before the import. ${failure.remediation}`,
                });
              default:
                return absurd(failure);
            }
          }
          return new SqlRecoveryOperationError({
            message:
              input.reason === "manual"
                ? `Snapshot ${recovery.id} was captured, but ${input.serviceName} could not resume.`
                : `${input.reason} failed after recovery snapshot ${recovery.id} was created.`,
            service: input.serviceName,
            operation: input.reason === "manual" ? "snapshot" : input.reason,
            recoverySnapshotId: recovery.id,
            cause,
            remediation: isProviderError(cause)
              ? `${cause.remediation} Use lando db:restore ${recovery.id} after resolving the failure if recovery is needed.`
              : input.reason === "manual"
                ? `Snapshot ${recovery.id} remains available. Resolve the database restart failure and start the service again.`
                : `Resolve the failure, then retry or restore recovery snapshot ${recovery.id} if needed.`,
          });
        }),
      );
      if (input.reason !== "manual") {
        yield* input.deps
          .pruneSnapshots({
            filter: {
              app: context.volume.app,
              store: context.volume.store,
              ownerKey: context.owner.ownerKey,
              service: context.metadata.service,
            },
            recovery: true,
            keepLatest: DEFAULT_SNAPSHOT_KEEP_LATEST,
            retainSnapshotIds: [recovery.id, ...(input.retainSnapshotIds ?? [])].map((id) =>
              SnapshotId.make(id),
            ),
          })
          .pipe(
            Effect.catch(() =>
              DateTime.now.pipe(
                Effect.flatMap((timestamp) =>
                  input.publish(
                    commandWarningEvent(
                      {
                        message: `Database ${input.serviceName} was updated, but older recovery snapshots could not be pruned.`,
                        code: "LANDO_RECOVERY_SNAPSHOT_RETENTION_FAILED",
                        remediation:
                          "Lando retries after the next import, reset, or restore. Run `lando db:snapshots` to see them.",
                        context: { service: input.serviceName },
                      },
                      timestamp,
                    ),
                  ),
                ),
                Effect.catch(() =>
                  Effect.logWarning("Could not publish recovery snapshot retention warning."),
                ),
              ),
            ),
          );
      }
      return { result, recoverySnapshotId: recovery.id, undoMetadata: metadata };
    }),
  });
