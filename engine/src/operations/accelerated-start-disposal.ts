import { mapFailures } from "@lando/sdk/command-result";
import { isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import { FileSyncStopError } from "@lando/sdk/errors";
import type { AbsolutePath, AppPlanBase, AppRef } from "@lando/sdk/schema";
import type { FileSyncError, RuntimeProviderShape } from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { Effect } from "effect";
import { mapFailureErrors } from "../lifecycle/failure-compensation.ts";
import { openJournal, readJournal, resolvePendingAcceleratedStart } from "./accelerated-start-journal.ts";
import {
  type PendingStart,
  digest,
  journalRecovery,
  pendingStartTransitions,
} from "./accelerated-start-record.ts";
import { verifyFileSyncStorage } from "./file-sync-storage.ts";

export const acceleratedStartStopError = (app: AppRef, cause: FileSyncError) =>
  new FileSyncStopError({
    engineId: cause.engineId,
    sessionRef: String(app.id),
    message: cause.message,
    remediation: cause.remediation,
    cause,
  });

/** Whoever goes by the record alone cannot finish a start whose file sync may hold the only copy of a file. */
export const unfinishedStartRefusal = (
  root: AbsolutePath,
  { engineId, appId }: Pick<PendingStart, "engineId" | "appId">,
) =>
  new FileSyncStopError({
    engineId,
    sessionRef: appId,
    message: `An unfinished start of the app in ${root} may hold files that are not in that folder yet.`,
    remediation: `Run \`lando destroy --keep-data\` in ${root}, then run the same command again.`,
  });

export const readDiscardableStart = (app: AppRef) =>
  readJournal(app).pipe(mapFailures((cause) => acceleratedStartStopError(app, cause)));

export const requireNoRetainedFileSync = Effect.fnUntraced(function* (app: AppRef, recorded: AppPlanBase) {
  const { pending } = yield* readDiscardableStart(app);
  if (pending !== null && pending.phase !== "completed")
    return yield* new FileSyncStopError({
      engineId: pending.engineId,
      sessionRef: pending.appId,
      message: "An unfinished start still needs the recorded app state. Lando kept the records and routes.",
      remediation: isPodmanStorageIdentity(pending.engineIdentity)
        ? "Keep the app records and sync history. Restore verifiable access to the Podman storage that owns them before retrying."
        : "Keep the app records, targets, and sync history. Reconnecting does not prove ownership without recorded storage evidence.",
    });

  const session = recorded.fileSync[0];
  if (app.kind === "user" && session !== undefined)
    return yield* new FileSyncStopError({
      engineId: session.engineId,
      sessionRef: recorded.id,
      message:
        "The applied app records accelerated file sync on storage Lando cannot verify. Lando kept the records and routes.",
      remediation:
        "Keep the app records, targets, and sync history. Reconnecting only helps if Lando can verify ownership from the recorded storage evidence.",
    });
});

export const pendingStartDisposal = Effect.fnUntraced(function* (
  app: AppRef,
  plan: AppPlanBase,
  provider: RuntimeProviderShape,
) {
  const attempt = yield* resolvePendingAcceleratedStart(app, plan).pipe(
    mapFailureErrors((cause) => acceleratedStartStopError(app, cause)),
  );
  if (attempt === null) return undefined;
  const { record: pending } = attempt;
  const storage = yield* verifyFileSyncStorage(provider, { ...pending, source: "journal" });
  const { path } = yield* readDiscardableStart(app);
  const failure = (message: string, cause?: unknown) =>
    new FileSyncStopError({
      engineId: pending.engineId,
      sessionRef: String(app.id),
      message,
      remediation: storeErrorRemediation(cause, journalRecovery(path)),
      ...(cause === undefined ? {} : { cause }),
    });
  const bucket = yield* openJournal(app).pipe(mapFailures((cause) => failure(cause.message, cause)));
  return {
    ...attempt,
    storage,
    clear: bucket
      .transition({
        transitions: pendingStartTransitions,
        operation: "abandon",
        state: (current) => {
          if (current === null) return "absent";
          return digest(current) === digest(pending) ? current.phase : "foreign";
        },
        next: () => null,
        illegal: () => failure("Pending journal ownership changed during destroy."),
      })
      .pipe(
        Effect.asVoid,
        Effect.catchTag("StateStoreError", (cause) =>
          Effect.fail(failure("Unable to complete pending-start disposal.", cause)),
        ),
        Effect.uninterruptible,
      ),
  };
});
