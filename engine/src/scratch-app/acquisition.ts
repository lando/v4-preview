import { DEPENDENCY_GATE_OPERATION } from "@lando/container-runtime/start-failure";
import { failureOutcomeFromCause, mapFailures, normalizeDefect } from "@lando/sdk/command-result";
import {
  LandofileVersionConstraintError,
  ScratchAppError,
  ServiceNotReadyError,
  ServiceStartError,
} from "@lando/sdk/errors";
import type { AbsolutePath, AppPlanBase } from "@lando/sdk/schema";
import type { EventService, FileSystem } from "@lando/sdk/services";
import { type Cause, Effect } from "effect";
import { compensateFailure } from "../lifecycle/failure-compensation.ts";
import { HeldAppLockKeys } from "../operations/app-mutation-lock.ts";
import { withRemediation } from "../operations/tooling-start-advice.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import type { ScratchReapResult, makeScratchReaper } from "./destroy.ts";
import { ScratchForkPolicyChanged } from "./fork-policy.ts";
import type { makeScratchLifecycleLock } from "./lifecycle-lock.ts";
import type { ScratchRegistry, ScratchRegistryEntry } from "./registry.ts";
import { scratchVolumeRetainedWarnings } from "./retained-volumes.ts";

interface AcquisitionRequest {
  readonly entry: ScratchRegistryEntry;
  readonly instanceRoot: AbsolutePath;
  readonly keepOnFailure: boolean;
}

interface AcquisitionServices {
  readonly registry: typeof ScratchRegistry.Service;
  readonly fileSystem: typeof FileSystem.Service;
  readonly events: typeof EventService.Service;
  readonly reap: Effect.Success<typeof makeScratchReaper>;
  readonly retainedIds: ReadonlySet<string>;
  readonly withLock: Effect.Success<typeof makeScratchLifecycleLock>;
}

const NOT_RETAINED_REMEDIATION =
  "Correct the source Landofile and retry scratch acquisition. Use --keep-on-failure to retain a failing instance for inspection.";

/**
 * When this scratch's own service or dependency failed, the cause advises reading logs that cleanup
 * removes, except `inspect-failed`, which names `lando doctor`. Reports print the advice of the whole
 * cause chain, so the cause itself is corrected.
 */
const withoutRemovedLogs = (cause: unknown, plan: AppPlanBase | undefined): unknown =>
  (cause instanceof ServiceNotReadyError && cause.app === plan?.name && cause.reason !== "inspect-failed") ||
  (cause instanceof ServiceStartError && cause.operation === DEPENDENCY_GATE_OPERATION)
    ? withRemediation(cause, NOT_RETAINED_REMEDIATION)
    : cause;

export const withScratchAcquisition = <A, E, R>(
  { entry, instanceRoot, keepOnFailure }: AcquisitionRequest,
  services: AcquisitionServices,
  acquire: (recordPlan: (plan: AppPlanBase) => void) => Effect.Effect<A, E, R>,
) => {
  const { id } = entry;
  const target = { id, instanceRoot };
  const cleanupFailure = (cause: Cause.Cause<ScratchAppError>) =>
    new ScratchAppError({
      operation: "cleanup",
      scratchId: id,
      message: `Automatic cleanup for scratch app ${id} reported a failure.`,
      remediation: `If the scratch is still listed, run \`lando scratch:destroy ${id}\`.`,
      cause: failureOutcomeFromCause(cause, normalizeDefect).error,
    });

  return services.withLock(
    target,
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* services.registry.upsert("acquire", entry);
        let plan: AppPlanBase | undefined;
        let retain = keepOnFailure;
        const work = Effect.suspend(() =>
          acquire((validated) => {
            plan = validated;
          }),
        ).pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              // This top-level refusal has no scratch identity to hand back to the caller.
              if (
                error instanceof LandofileVersionConstraintError ||
                (error instanceof ScratchAppError && error.cause instanceof ScratchForkPolicyChanged)
              )
                retain = false;
            }),
          ),
          mapFailures((error) => {
            if (!(error instanceof ScratchAppError)) return error;
            const readiness = error.cause instanceof ServiceNotReadyError ? error.cause : undefined;
            const cause = retain ? error.cause : withoutRemovedLogs(error.cause, plan);
            if (readiness === undefined && !retain && cause === error.cause) return error;
            return new ScratchAppError({
              operation: error.operation,
              message: readiness === undefined ? error.message : `${error.message} ${readiness.message}`,
              remediation: cause === error.cause ? error.remediation : NOT_RETAINED_REMEDIATION,
              ...(retain ? { scratchId: id } : {}),
              cause,
            });
          }),
        );
        const warnRetained = (result: ScratchReapResult) =>
          result.finalized || result.skipped.length === 0
            ? Effect.void
            : publishCommandWarnings(scratchVolumeRetainedWarnings(id, result.skipped), {
                events: services.events,
              }).pipe(Effect.catchCause(() => Effect.void));
        const reap = (reason: "acquire-failure" | "scope-close") =>
          Effect.suspend(() =>
            services.reap({
              ...target,
              reason,
              ...(plan === undefined ? { materializationOnly: true } : { plan }),
            }),
          ).pipe(Effect.tap(warnRetained), Effect.asVoid);
        const result = yield* compensateFailure(
          restore(work),
          Effect.suspend(() =>
            retain
              ? Effect.void
              : reap("acquire-failure").pipe(
                  Effect.catchCause((cause) => Effect.fail(cleanupFailure(cause))),
                ),
          ),
          "cleanup",
        );
        if (!entry.detached) {
          yield* Effect.addFinalizer(() =>
            services
              .withLock(
                target,
                services.registry.get(id).pipe(
                  Effect.catch(() => Effect.succeed(undefined)),
                  Effect.flatMap((current) =>
                    current !== undefined
                      ? Effect.succeed(!current.detached)
                      : services.fileSystem
                          .exists(instanceRoot)
                          .pipe(Effect.catch(() => Effect.succeed(true))),
                  ),
                  Effect.flatMap((owned) =>
                    owned && !services.retainedIds.has(id) ? reap("scope-close") : Effect.void,
                  ),
                ),
              )
              .pipe(
                Effect.provideService(HeldAppLockKeys, new Set()),
                Effect.catchCause((cause) =>
                  Effect.gen(function* () {
                    const failure = cleanupFailure(cause);
                    yield* publishCommandWarnings(
                      [
                        {
                          code: "LANDO_SCRATCH_CLEANUP_FAILED",
                          message: failure.message,
                          remediation: failure.remediation,
                          context: { scratch: id },
                        },
                      ],
                      { events: services.events },
                    ).pipe(Effect.catchCause(() => Effect.void));
                  }),
                ),
              ),
          );
        }
        return result;
      }),
    ),
  );
};
