import {
  type InterruptedPublicationResult,
  interruptedPublicationRefusalText,
  publicationCleanupFailure,
} from "@lando/container-runtime/interrupted-publication";
import { mapFailures } from "@lando/sdk/command-result";
import { SqlRecoveryUnavailableError, type StateStoreError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import type { VolumeRef } from "@lando/sdk/schema";
import { DateTime, Effect, Option, absurd } from "effect";

import type { SqlPublisher } from "./progress.ts";
import type { ReplacementOutcome } from "./recovery-target.ts";

export type InterruptedRestoreFinisher = (input: {
  /** Names the store as the plan declares it, not by its native volume name. */
  readonly ref: VolumeRef;
  readonly coordinationKey: string;
}) => Effect.Effect<InterruptedPublicationResult, StateStoreError>;

type InterruptedRestoreInput = {
  readonly finishInterrupted: ReturnType<InterruptedRestoreFinisher>;
  readonly serviceName: string;
  readonly publish: SqlPublisher;
  /** The caller will stop the database and call again, so a running one is not a refusal yet. */
  readonly mayDefer: boolean;
};

/**
 * Finish a restore, import, or upgrade that was cut short, before anything reads or copies the volume.
 * Runs under the volume lock. `changed` means the data on disk is not what the database last ran on.
 * `deferred` means only the running database is in the way.
 */
export const finishInterruptedRestore = Effect.fnUntraced(function* (
  input: InterruptedRestoreInput,
): Effect.fn.Return<"unchanged" | "changed" | "deferred", SqlRecoveryUnavailableError> {
  const { serviceName, mayDefer } = input;
  const unavailable = (detail: {
    readonly message?: string;
    readonly reason: string;
    readonly remediation: string;
    readonly cause?: unknown;
  }) =>
    new SqlRecoveryUnavailableError({
      message:
        detail.message ??
        `An earlier restore, import, or upgrade of the database volume for ${serviceName} was cut short and couldn't be finished.`,
      service: serviceName,
      reason: detail.reason,
      remediation: detail.remediation,
      ...(detail.cause === undefined ? {} : { cause: detail.cause }),
    });
  const result = yield* input.finishInterrupted.pipe(
    mapFailures((cause, role) => {
      const { reason, remediation } = publicationCleanupFailure(cause, role);
      return unavailable({ reason: `Lando could not finish it: ${reason}.`, remediation, cause });
    }),
  );
  switch (result.kind) {
    case "none":
    case "retired":
      return "unchanged";
    case "reconciled": {
      if (result.outcome === "nothing-to-do") return "unchanged";
      const action = result.operation === "upgrade" ? "upgrade" : "restore";
      yield* input
        .publish(
          MessageInfoEvent.make({
            body:
              result.outcome === "finished-swap"
                ? `Finished an interrupted ${action} of ${serviceName}.`
                : `Discarded an interrupted ${action} of ${serviceName}; its previous data is unchanged.`,
            timestamp: yield* DateTime.now,
          }),
        )
        .pipe(Effect.catch(() => Effect.logWarning("Could not publish the interrupted restore notice.")));
      return result.outcome === "finished-swap" ? "changed" : "unchanged";
    }
    case "refused": {
      const own = result.reason === "held" ? result.holders : [];
      if (mayDefer && own.length > 0 && own.every(({ service }) => service === serviceName))
        return "deferred";
      const others = own.filter(({ service }) => service === undefined);
      if (result.reason !== "held" || others.length > 0) {
        const { reason, remediation } = interruptedPublicationRefusalText(
          result.reason === "held" ? { ...result, holders: others } : result,
        );
        return yield* unavailable({
          reason: `Lando could not finish it: ${reason.replace(/[.\s]*$/u, "")}.`,
          remediation,
          ...("cause" in result ? { cause: result.cause } : {}),
        });
      }
      const names = own.map(({ service }) => service).join(" and ");
      return yield* unavailable({
        message: `An earlier restore, import, or upgrade of the database volume for ${serviceName} was cut short, and it can't be finished while ${names} ${own.length === 1 ? "is" : "are"} running.`,
        reason: "Some of the old data may still be in place.",
        remediation: "Run `lando start` to finish it, then retry.",
      });
    }
    default:
      return absurd(result);
  }
});

const SETTLE_TIMEOUT = "30 seconds";

/**
 * What the data is after a restore passed its last check but never reported the replacement complete.
 * Runs under the volume lock with the database stopped. Without that report the old copy was never
 * disposed of, so a volume with nothing left to finish was never touched. Undefined when unknown.
 */
export const settleOwnRestore = Effect.fnUntraced(function* (
  finish: ReturnType<InterruptedRestoreFinisher>,
): Effect.fn.Return<ReplacementOutcome | { readonly beforeStart: string } | undefined, StateStoreError> {
  // Interruptible even though the caller is not, so that the timeout can end it.
  const settled = yield* Effect.interruptible(finish).pipe(Effect.timeoutOption(SETTLE_TIMEOUT));
  if (Option.isNone(settled)) return undefined;
  const result = settled.value;
  switch (result.kind) {
    case "none":
      return "unchanged";
    case "reconciled":
      return result.outcome === "finished-swap" ? "replaced" : "unchanged";
    case "retired":
      return result.because;
    case "refused": {
      const { reason, beforeStart } = interruptedPublicationRefusalText(result);
      yield* Effect.logWarning(`Could not finish the restore: ${reason}.`);
      return beforeStart === undefined ? undefined : { beforeStart };
    }
    default:
      return absurd(result);
  }
});
