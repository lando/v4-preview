import { RedactionService } from "@lando/redaction/service";
import {
  mapDefectCause,
  mapFailureCause,
  raceJoined,
  unscopedFailureReason,
} from "@lando/sdk/command-result";
import {
  ProviderInternalError,
  SqlCredentialAdminAuthError,
  SqlCredentialApplyError,
  SqlCredentialTargetError,
} from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import { runProbeDetailed } from "@lando/sdk/probe";
import type { DatabaseConnection, VolumeCreationFact } from "@lando/sdk/schema";
import { EventService } from "@lando/sdk/services";
import { Clock, DateTime, Duration, Effect, Option, Result, absurd } from "effect";
import { isAdmissionError } from "../execution/admission.ts";
import type { CredentialClock } from "../operations/database-convergence/credential-clock.ts";
import {
  type CredentialMutationEvidence,
  makeCredentialMutationEvidence,
} from "../operations/database-convergence/mutation-evidence.ts";
import { credentialRetryWindow } from "../operations/database-convergence/probe-policy.ts";
import {
  databaseNotReadyRemediation,
  prepareReconciliation,
} from "../operations/database-convergence/reconcile.ts";
import { runningOrRestartExpected } from "../operations/service-readiness-supervision.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import type { CredentialAttempt, CredentialFailure } from "./activation-credential-policy.ts";
import { settleOrdinaryFailure } from "./failure-compensation.ts";

export const credentialBudgetMs = (family: DatabaseConnection["family"]) =>
  family === "postgres" ? 12_000 : 32_000;

const failed = (failure: CredentialFailure): CredentialAttempt => ({ kind: "failed", failure });
export const boundCredentialAttempt = Effect.fnUntraced(function* <E, R>(input: {
  readonly providerId: string;
  readonly clock: CredentialClock;
  readonly work: (evidence: CredentialMutationEvidence) => Effect.Effect<CredentialAttempt | undefined, E, R>;
}) {
  const evidence = makeCredentialMutationEvidence();
  const expired = (snapshot: ReturnType<CredentialMutationEvidence["snapshot"]>) =>
    failed(
      snapshot.mutation !== "none"
        ? {
            reason: "timeout-after-mutation",
            detail: "The credential budget expired after a database write may have been dispatched.",
            ...snapshot,
          }
        : {
            reason: "timeout",
            detail: "The activation credential budget expired before any database write.",
            ...snapshot,
            guidance: databaseNotReadyRemediation,
          },
    );
  if (input.clock.budgetMs <= 0) return expired(evidence.snapshot());
  const redaction = yield* RedactionService;
  return yield* raceJoined(
    input.work(evidence).pipe(Effect.map((value) => ({ _tag: "Completed" as const, value }))),
    // The clock re-arms its own deadline, so one race across the attempt replaces a fixed timer.
    input.clock.expiry.pipe(Effect.as({ _tag: "TimedOut" as const })),
  ).pipe(
    Effect.map((settled) => (settled._tag === "Completed" ? settled.value : expired(evidence.snapshot()))),
    Effect.catchCause((cause) => {
      const reason = unscopedFailureReason(cause);
      const error = reason?._tag === "Fail" ? reason.error : undefined;
      if (
        error instanceof SqlCredentialApplyError ||
        error instanceof SqlCredentialTargetError ||
        error instanceof SqlCredentialAdminAuthError
      ) {
        return redaction.forProfile("secrets").pipe(
          Effect.map((profile) => {
            const detail = profile.redactString(error.message);
            switch (error._tag) {
              case "SqlCredentialApplyError":
                return failed({
                  reason: error.phase,
                  detail,
                  ...evidence.snapshot(),
                  ...(error.kind === undefined ? {} : { kind: error.kind }),
                  ...(error.exitCode === undefined ? {} : { exitCode: error.exitCode }),
                  guidance: profile.redactString(error.remediation),
                });
              case "SqlCredentialAdminAuthError":
                return failed({
                  reason: error.reason,
                  detail,
                  guidance:
                    "Restore the previous working credentials or ask a database administrator to verify an authorized login.",
                });
              case "SqlCredentialTargetError":
                return failed({
                  reason: error.reason,
                  detail,
                  ...evidence.snapshot(),
                  guidance:
                    error.reason === "not-running"
                      ? "Check why the database stopped or failed to start."
                      : error.reason === "unsafe-name"
                        ? profile.redactString(error.remediation)
                        : "Check the catalog service, applied placement, and owned database storage.",
                });
              default:
                return absurd<never>(error);
            }
          }),
        );
      }
      return Effect.failCause(
        mapDefectCause(
          mapFailureCause(cause, (error) =>
            isAdmissionError(error)
              ? error
              : new ProviderInternalError({
                  providerId: input.providerId,
                  operation: "database-credential-convergence",
                  message: "The database credential operation failed unexpectedly.",
                  remediation:
                    "Inspect the database for partial changes, then retry the same command with the same selection.",
                }),
          ),
          () => "The database credential operation failed unexpectedly.",
        ),
      );
    }),
  );
});

export const attemptActivationCredential = Effect.fn("Activation.attemptCredential")(function* (
  input: Parameters<typeof prepareReconciliation>[0] & {
    readonly createdVolumes?: readonly VolumeCreationFact[];
    readonly clock: CredentialClock;
  },
) {
  const { service, desired, clock } = input;
  const redaction = yield* RedactionService;
  const evidence = input.mutationEvidence ?? makeCredentialMutationEvidence();
  // One attempt covers every read before the first database write, including the revalidation
  // `apply` repeats under the volume lock, so a server still starting up is retried wherever it
  // refuses. Write evidence ends the retries: a write that may have been dispatched never repeats.
  const converge = Effect.gen(function* () {
    const ready = yield* prepareReconciliation({ ...input, mutationEvidence: evidence });
    return { ready, updated: yield* ready.apply };
  });
  const retriesBeforeWrite = (error: unknown) =>
    evidence.snapshot().mutation === "none" &&
    ((error instanceof SqlCredentialAdminAuthError &&
      (error.reason === "admin-password-required" || error.reason === "rejected")) ||
      (error instanceof SqlCredentialTargetError && error.reason === "not-running") ||
      (error instanceof SqlCredentialApplyError && error.phase === "preflight" && error.retryable === true));
  // Nothing starts a server again that exited without a restart policy, so waiting for it is pointless.
  const stoppedForGood = (error: unknown) =>
    error instanceof SqlCredentialTargetError && error.reason === "not-running"
      ? input.provider.inspect({ app: input.plan.id, service: service.name, plan: input.plan }).pipe(
          Effect.map((runtime) => !runningOrRestartExpected(service, runtime)),
          Effect.orElseSucceed(() => false),
        )
      : Effect.succeed(false);
  const { windowMs, delay } = credentialRetryWindow(desired.family);
  const delayMs = Duration.toMillis(delay);
  const { last } = yield* runProbeDetailed(
    {
      id: `database-credentials:${service.name}`,
      // The clock, not an attempt count, ends the pre-write wait: a server that has not answered is
      // retried up to the readiness-supervisor ceiling, and the family window closes the retries
      // once it has. An attempt that has begun a write finishes inside that same budget. The count
      // only bounds a runaway, so it allows twice the attempts that ceiling could pace out and can
      // never be the terminator the deadline is racing with.
      policy: { maxAttempts: 2 * (Math.ceil(clock.startupBudgetMs / delayMs) + 1), delay },
      classify: ({ result, settledAt, retry }) => {
        if (Result.isSuccess(result) || !retry) return "green";
        const answeredAt = clock.answeredAt();
        if (answeredAt === undefined) return "red";
        return settledAt + delayMs - answeredAt < windowMs ? "red" : "green";
      },
    },
    Effect.gen(function* () {
      const result = yield* settleOrdinaryFailure(converge);
      const settledAt = yield* Clock.currentTimeMillis;
      const retry =
        Result.isFailure(result) &&
        retriesBeforeWrite(result.failure) &&
        !(yield* stoppedForGood(result.failure));
      // Nothing has answered while a retryable refusal keeps arriving, so raise the ceiling.
      if (retry && clock.answeredAt() === undefined) yield* clock.allowStartupWait;
      return { result, settledAt, retry };
    }),
  );
  const result = last?.value.result;
  if (result === undefined)
    return failed({
      reason: "unavailable",
      detail: "Credential preflight did not return a completed result.",
    });
  const { ready, updated } = yield* Effect.fromResult(result);
  const { nativeName, generation, ownerRoot } = ready.volume;
  const fresh = input.createdVolumes?.some(
    (fact) =>
      fact.nativeName === nativeName && fact.generation === generation && fact.ownerRoot === ownerRoot,
  );
  if (fresh || updated.outcome !== "applied" || updated.changedMembers.length === 0) {
    return { kind: "verified", containerId: ready.containerId } satisfies CredentialAttempt;
  }
  if (updated.databaseCreation !== undefined) {
    const { otherDatabases, omittedCount } = updated.databaseCreation;
    const inventory =
      otherDatabases.length === 0
        ? "No other user databases were found."
        : `Other user databases: ${otherDatabases.join(", ")}${omittedCount > 0 ? ` (at least ${omittedCount} more omitted)` : ""}.`;
    const profile = yield* redaction.forProfile("secrets");
    yield* publishCommandWarnings([
      {
        code: "LANDO_DATABASE_CREATED_ON_EXISTING_STORAGE",
        message: profile.redactString(
          `Created the empty database ${desired.creds.database} for ${service.name} on existing storage. ${inventory}`,
        ),
        remediation:
          "Set creds.database back to the previous database name to use its data, or restore a backup into the new database.",
        context: { service: service.name, family: desired.family, database: desired.creds.database },
      },
    ]);
  }
  const events = yield* Effect.serviceOption(EventService);
  if (Option.isSome(events))
    yield* events.value
      .publish(
        MessageInfoEvent.make({
          body: `Applied changed database credentials to \`${service.name}\`: ${updated.changedMembers.join(", ")}`,
          timestamp: yield* DateTime.now,
        }),
      )
      .pipe(Effect.catch(() => Effect.void));
  return {
    kind: "verified",
    containerId: ready.containerId,
    change: { service: service.name, family: desired.family, changedMembers: updated.changedMembers },
  } satisfies CredentialAttempt;
});
