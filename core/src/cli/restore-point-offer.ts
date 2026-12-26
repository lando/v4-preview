import {
  type IncompleteStartCommand,
  withIncompleteStartNotice,
} from "@lando/engine/operations/start-incomplete-notice";
import { ContinueCommand, restorePointTime } from "@lando/engine/operations/upgrade-restore-remediation";
import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import { EventCommandExecutor } from "@lando/engine/services/event-command-executor";
import { annotateFailureContext, failureOutcomeFromCause } from "@lando/sdk/command-result";
import { ServiceDataVersionError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { SnapshotId, type StartAppResult } from "@lando/sdk/schema";
import { DataMover, EventService, RuntimeCwd } from "@lando/sdk/services";
import { type Cause, DateTime, Effect, Option, Schema } from "effect";
import { askForConsent, canConfirmCommand } from "./require-confirmation";
import { specFlagsOf, stringArrayFlag } from "./spec/input-coercion";

type RestorePoint = NonNullable<ServiceDataVersionError["restorePoint"]>;
type DataVersionChange = NonNullable<StartAppResult["dataVersionChanges"]>[number];

/** The fields of the `db:restore` result this needs. The plugin that owns the command owns its schema. */
const RestoreResult = Schema.Struct({
  recoverySnapshotId: Schema.String,
  undoPrerequisite: Schema.optionalKey(
    Schema.Struct({ command: Schema.optionalKey(Schema.String), series: Schema.optionalKey(Schema.String) }),
  ),
});

/** The refusal, when it is the whole failure. Anything that failed beside it must reach the user. */
const soleRefusal = (cause: Cause.Cause<unknown>): ServiceDataVersionError | undefined => {
  const { error, additionalErrors } = failureOutcomeFromCause(cause);
  return error instanceof ServiceDataVersionError && additionalErrors.length === 0 ? error : undefined;
};

const restoreQuestion = Effect.fnUntraced(function* (refusal: ServiceDataVersionError, point: RestorePoint) {
  const { dataVersion, imageVersion } = refusal.dataVersion;
  return escapeDiagnosticText(
    `${refusal.service} holds ${point.label} ${dataVersion} data, which ${imageVersion} can't open. Go back to the restore point from ${yield* restorePointTime(point.createdAt)}? Changes made since then are saved as an undo point.`,
  );
});

/** Another snapshot than the one Lando found must never be restored, or lead to a question about this one. */
const withUnusableIds = (refusal: ServiceDataVersionError, ids: ReadonlyArray<string>) =>
  new ServiceDataVersionError({
    ...refusal,
    // An error's message is not enumerable.
    message: refusal.message,
    remediation: `${ids.join(", ")} can't take ${refusal.service} back to version ${refusal.dataVersion.imageVersion}. ${refusal.remediation}`,
  });

/** The ids that Lando does not know to be of another service's data. */
const idsFor = Effect.fnUntraced(function* (service: string, ids: ReadonlySet<string>) {
  const mover = yield* Effect.serviceOption(DataMover);
  if (Option.isNone(mover)) return [...ids];
  return yield* Effect.filter([...ids], (id) =>
    mover.value.listSnapshots({ id: SnapshotId.make(id) }).pipe(
      Effect.map(([found]) => found?.metadata === undefined || found.metadata.service === service),
      Effect.catch(() => Effect.succeed(true)),
    ),
  );
});

/** How to return to the data the restore replaced, as far as `db:restore` could tell. */
const undoAdvice = (
  { service, label, from }: { readonly service: string; readonly label: string; readonly from: string },
  { recoverySnapshotId: undo, undoPrerequisite }: typeof RestoreResult.Type,
): string => {
  const saved = ` The ${from} data is saved as undo point ${undo}.`;
  const restore = `lando db:restore ${undo} --service ${service}`;
  const { command, series } = undoPrerequisite ?? {};
  if (command !== undefined)
    return `${saved} To return to it, run \`${command}\`, then \`${restore}\`, then \`lando start\`.`;
  if (series !== undefined)
    return `${saved} To return to it, select ${label} ${series} in the Dockerfile of ${service}, then run \`${restore} --any-series\`, then \`lando start\`.`;
  return saved;
};

/**
 * Runs the one restore implementation, `db:restore`. It saves the current data before replacing it. The
 * refusal already compared the versions, and `db:restore` can't for an image the app builds.
 */
const goBack = Effect.fn("RestorePointOffer.goBack")(function* (
  refusal: ServiceDataVersionError,
  point: RestorePoint,
) {
  const { service } = refusal;
  const { value } = yield* (yield* EventCommandExecutor).run({
    command: "db:restore",
    flags: { service, yes: true, "any-series": true },
    args: { snapshot: point.id },
    argv: [],
    cwd: yield* RuntimeCwd,
    silent: true,
    returnValue: true,
  });
  const restored = Option.getOrUndefined(Schema.decodeUnknownOption(RestoreResult)(value));
  const from = refusal.dataVersion.dataVersion ?? "newer";
  const undoText = restored === undefined ? "" : undoAdvice({ service, label: point.label, from }, restored);
  yield* (yield* EventService).publish(
    MessageInfoEvent.make({
      body: `${service} is back on the ${point.label} ${point.series} restore point from ${yield* restorePointTime(point.createdAt)}.${undoText}`,
      timestamp: yield* DateTime.now,
    }),
  );
  return {
    service,
    from,
    to: point.series,
    ...(restored === undefined ? {} : { restorePoint: restored.recoverySnapshotId }),
  } satisfies DataVersionChange;
});

/**
 * Runs a start-like command. When it refuses data that the selected version can't open and a restore
 * point fits, this offers to go back to it, then runs the command again. `--restore-point` answers in
 * advance; `--yes` doesn't, because it never approved replacing data. Each database is offered once.
 */
export const withRestorePointOffer = Effect.fn("RestorePointOffer.run")(function* <
  A extends Pick<StartAppResult, "dataVersionChanges">,
  E,
  R,
>(input: unknown, attempt: Effect.Effect<A, E, R>, command: IncompleteStartCommand) {
  const unusedIds = new Set(stringArrayFlag(specFlagsOf(input), "restore-point"));
  const changes = new Map<string, DataVersionChange>();
  const approve = Effect.fnUntraced(function* (cause: Cause.Cause<E>) {
    const refusal = soleRefusal(cause);
    if (refusal === undefined) return yield* Effect.failCause(cause);
    const point = changes.has(refusal.service) ? undefined : refusal.restorePoint;
    if (point !== undefined && unusedIds.delete(point.id)) return { refusal, point };
    // Without a list of the snapshots, nothing is known about the ids. The refusal says so.
    if (unusedIds.size > 0 && refusal.cause !== undefined) return yield* Effect.failCause(cause);
    const unusable = yield* idsFor(refusal.service, unusedIds);
    if (unusable.length > 0) return yield* withUnusableIds(refusal, unusable);
    if (
      point !== undefined &&
      (yield* canConfirmCommand(input)) &&
      (yield* askForConsent(yield* restoreQuestion(refusal, point))) === "accepted"
    )
      return { refusal, point };
    return yield* Effect.failCause(cause);
  });
  /** A later failure must name what earlier databases went back from. */
  const namingUndoPoints = <B, E2, R2>(effect: Effect.Effect<B, E2, R2>) =>
    Effect.catchCause(effect, (cause) => {
      const undoPoints = [...changes.values()].flatMap(({ restorePoint = [] }) => restorePoint);
      return Effect.failCause(
        undoPoints.length === 0 ? cause : annotateFailureContext(cause, { undoPoints }),
      );
    });
  while (true) {
    // The restore runs outside the notice: once it starts, "nothing changed" would be wrong.
    const outcome = yield* withIncompleteStartNotice(
      attempt.pipe(
        Effect.provideService(ContinueCommand, { ...command, restorePoints: [...unusedIds] }),
        Effect.map((result) => ({ result })),
        Effect.catchCause(approve),
      ),
      { ...command, ...(changes.size === 0 ? {} : { restored: [...changes.keys()] }) },
    ).pipe(namingUndoPoints);
    if ("point" in outcome) {
      const change = yield* namingUndoPoints(goBack(outcome.refusal, outcome.point));
      changes.set(change.service, change);
      continue;
    }
    yield* publishCommandWarnings(
      [...unusedIds].map((id) => ({
        code: "LANDO_RESTORE_POINT_NOT_NEEDED",
        message: `Restore point ${id} was not needed, so Lando did not use it.`,
        remediation: `To replace the current data with it anyway, run \`lando db:restore ${id}\`.`,
        context: { restorePoint: id },
      })),
    );
    const { result } = outcome;
    return changes.size === 0
      ? result
      : { ...result, dataVersionChanges: [...changes.values(), ...(result.dataVersionChanges ?? [])] };
  }
});
