import { mapFailures } from "@lando/sdk/command-result";
import { StateStore } from "@lando/sdk/services";
import { Effect, Exit, Option, Schema } from "effect";
import { lookup, makeInput, needsClaim, offerPolicy, precheck, precheckEligibility } from "./admission.ts";
import { admit, beforeStartApproval } from "./admit.ts";
import type { BundleReceiver, WorkspaceOrigin, WorkspaceTargetCapabilities } from "./capabilities.ts";
import { capacityWarnings, sampleForAdmission } from "./capacity.ts";
import { prepareCreate } from "./create-source.ts";
import { WorkspaceIntent } from "./intent.ts";
import { contention, failureError, receipt, unavailableRequest } from "./receipts.ts";
import { reconcileOthers, reconcileWorkspace } from "./reconcile.ts";
import { guardRemovalAuthority } from "./removal-authority.ts";
import { offerIn } from "./selectors.ts";
import { openWorkspaceTarget } from "./state.ts";
import { makeTargetAdministration } from "./target-administration.ts";
import { makeTargetLocks } from "./target-locks.ts";
import {
  type PreflightEvidence,
  makePreflightFailures,
  prepareExisting,
  removalCheckpoint,
  restoreRemovalQuiescence,
} from "./target-preflight.ts";
import { makeTargetQuote } from "./target-quote.ts";
import { makeTargetReads } from "./target-reads.ts";
import { getState, respond, respondContended, storeRefusal } from "./target-response.ts";
import { makeTargetUses } from "./target-uses.ts";
import { perform } from "./work.ts";
import { finishQuiescedStop } from "./work-failure.ts";

type Dispatch = {
  readonly origin: WorkspaceOrigin;
  readonly intent: unknown;
  readonly digest: string;
  readonly receive?: BundleReceiver;
  readonly resume?: boolean;
};

/** Internal target controller; peer provenance is supplied by the transport, never decoded from the intent. */
export const makeWorkspaceTarget = Effect.fnUntraced(function* (capabilities: WorkspaceTargetCapabilities) {
  const store = yield* StateStore;
  const bucket = yield* openWorkspaceTarget;
  const locks = makeTargetLocks(store, bucket.path);
  const mutate = Effect.fnUntraced(function* (dispatch: Dispatch) {
    const intent = yield* Schema.decodeUnknownEffect(WorkspaceIntent)(dispatch.intent, {
      onExcessProperty: "error",
    }).pipe(mapFailures(() => failureError({ tag: "machine", reason: "protocol" })));
    const input = makeInput(dispatch.origin, intent);
    if (input.digest !== dispatch.digest)
      return yield* failureError({ tag: "request", reason: "intent-changed" }, receipt(intent));
    if (intent.method === "remove" && dispatch.origin.origin === "ssh" && intent.includeIgnored) {
      return yield* failureError({ tag: "remove", reason: "not-host" }, receipt(intent));
    }
    let preflight: PreflightEvidence = "unread";
    let preflightWarnings: readonly string[] = [];
    let enteredOwnerScope = false;
    const failures = makePreflightFailures(bucket, input);
    return yield* Effect.gen(function* () {
      const initial = yield* getState(bucket, input);
      const prior = lookup(initial, input);
      preflight = prior;
      if (prior._tag === "Replay" || prior._tag === "Failed") return yield* respond(prior, input);
      const early = precheckEligibility(initial, input, { found: prior, phase: "transfer" });
      const { lifecycle, git, sampleHeadroom } = capabilities;
      const missing =
        !lifecycle ||
        ((intent.method === "create" || intent.method === "remove") && !git) ||
        ((intent.method === "create" || intent.method === "start") && !sampleHeadroom) ||
        (intent.method === "create" && intent.agent !== undefined && !capabilities.resolveAgent);
      if (early?.tag === "machine" && (prior._tag === "Resume" || !missing))
        return yield* storeRefusal(bucket, input, { failure: early, warnings: [] });
      if (missing)
        return yield* unavailableRequest(intent, prior._tag === "Resume" ? prior.journal : undefined);
      const admissionSample =
        intent.method === "create" || intent.method === "start" ? sampleHeadroom : undefined;
      const reconciliation = { bucket, locks, lifecycle, bounded: intent.method === "start" };
      const otherWarnings = yield* reconcileOthers(reconciliation, intent.workspaceId);
      preflightWarnings = otherWarnings;
      const attempt = yield* locks.workspace(
        intent.workspaceId,
        "exclusive",
        failures.scope(
          Effect.gen(function* () {
            let before = yield* getState(bucket, input);
            let found = lookup(before, input);
            preflight = found;
            if (found._tag === "Replay" || found._tag === "Failed") return yield* respond(found, input);
            // From here through scope cleanup, the workspace lock prevents a concurrent tombstone.
            enteredOwnerScope = true;
            const workspace = found.workspace;
            const visit = workspace && (yield* reconcileWorkspace(reconciliation, before, workspace));
            const warnings =
              visit?.warning && !otherWarnings.includes("reconcile-failed")
                ? [...otherWarnings, "reconcile-failed"]
                : otherWarnings;
            preflightWarnings = warnings;
            if (visit?.outcome === "reconciled" || visit?.outcome === "expiry-settled") {
              before = yield* getState(bucket, input);
              found = lookup(before, input);
              preflight = found;
              if (found._tag === "Replay" || found._tag === "Failed") return yield* respond(found, input);
            }
            const expiryPending =
              visit?.outcome === "expiry-pending" ||
              (visit?.outcome === "expiry-unobserved" && intent.method !== "stop");
            const removalResume = dispatch.resume === true ? removalCheckpoint(input, found) : undefined;
            const phase = removalResume && !expiryPending ? "quiesce-removal" : "transfer";
            const eligibility = precheckEligibility(before, input, { found, phase });
            if (
              eligibility &&
              !(expiryPending && eligibility.tag === "remove" && eligibility.reason === "not-stopped")
            )
              return yield* storeRefusal(bucket, input, {
                failure: eligibility,
                warnings: [...warnings, ...capacityWarnings(before, {})],
              });
            if (expiryPending)
              return yield* contention("busy", { ...receipt(intent, { warnings }), delivery: "unknown" });
            const reject = failures.reject(found, warnings);
            const sampled = yield* Effect.exit(
              sampleForAdmission(admissionSample, needsClaim(intent, found, phase)),
            );
            if (Exit.isFailure(sampled)) return yield* reject(sampled.cause);
            const sample = sampled.value;
            const state = yield* getState(bucket, input);
            const earlyRefusal = precheck(state, input, found, sample, phase);
            if (earlyRefusal)
              return yield* storeRefusal(bucket, input, {
                failure: earlyRefusal,
                warnings:
                  earlyRefusal.tag === "machine"
                    ? warnings
                    : [...warnings, ...capacityWarnings(state, sample)],
              });
            const policy = offerPolicy(
              offerIn(state, found.workspace?.scope.offer ?? intent.scope.offer),
              dispatch.origin,
            );
            const preparationResult = yield* Effect.exit(
              intent.method === "create" && git
                ? prepareCreate(
                    { ...input, intent },
                    {
                      bucket,
                      state,
                      ...(found._tag === "Resume" ? { resume: { ...found, ...policy } } : {}),
                      git,
                      locks,
                      ...(dispatch.receive === undefined ? {} : { receive: dispatch.receive }),
                    },
                  ).pipe(
                    Effect.tap(({ repository }) =>
                      intent.agent !== undefined && capabilities.resolveAgent
                        ? capabilities.resolveAgent(repository, intent.agent)
                        : Effect.void,
                    ),
                  )
                : Effect.succeed(undefined),
            );
            if (Exit.isFailure(preparationResult)) return yield* reject(preparationResult.cause);
            const preparation = preparationResult.value;
            const insideRepo = Effect.gen(function* () {
              const ready = yield* beforeStartApproval(reconciliation, input, { found, state, warnings });
              preflight = ready;
              const rejectReady = failures.reject(ready, warnings);
              const checked = yield* Effect.exit(
                Effect.gen(function* () {
                  const current = removalResume
                    ? yield* restoreRemovalQuiescence(removalResume, {
                        bucket,
                        lifecycle,
                        warnings,
                        ...policy,
                      })
                    : ready;
                  return yield* prepareExisting(input, current, { lifecycle, locks, ...policy });
                }),
              );
              if (Exit.isFailure(checked)) return yield* rejectReady(checked.cause);
              const removal = checked.value;
              const admission = yield* Effect.exit(
                admit(bucket, input, {
                  start: { lifecycle, state, workspace: ready.workspace },
                  sampleHeadroom: admissionSample,
                  warnings,
                  ...(preparation === undefined ? {} : { preparation }),
                  ...(removal === undefined ? {} : { removal }),
                }),
              );
              if (Exit.isFailure(admission)) return yield* rejectReady(admission.cause);
              // Admission handed off; work reports its own progress.
              preflight = undefined;
              const result = admission.value;
              if (result._tag !== "Work") return yield* respond(result, input);
              // Quiescence can satisfy a stop that need not dispatch, but cannot resolve an outstanding token.
              if (
                intent.method === "stop" &&
                (found.workspace?.state === "stopped" ||
                  visit?.outcome === "expiry-settled" ||
                  found._tag === "Resume") &&
                result.journal.pending === undefined
              ) {
                const stopped = yield* finishQuiescedStop({ bucket, lifecycle, intent }, result);
                if (stopped !== undefined) return stopped;
              }
              return yield* perform(
                {
                  bucket,
                  lifecycle,
                  input,
                  locks,
                  ...policy,
                  warnings: result.warnings,
                  ...(git === undefined ? {} : { git }),
                  ...(preparation === undefined ? {} : { preparation }),
                  ...(removal === undefined ? {} : { removal }),
                },
                result,
              );
            });
            return found.workspace !== undefined && intent.method !== "create"
              ? yield* locks.repository(
                  found.workspace.repository.commonDir,
                  intent.method === "remove" ? "exclusive" : "shared",
                  insideRepo,
                )
              : yield* insideRepo;
          }),
          () => preflight,
        ),
      );
      if (Option.isSome(attempt)) return yield* attempt.value;
      return yield* respondContended(bucket, input, {
        transients: locks.transients,
        warnings: otherWarnings,
        onLookup: (found) => {
          preflight = found;
        },
      });
    }).pipe(
      Effect.catchCause((cause) => {
        const reported = failures.report(cause, preflight, preflightWarnings);
        // Scoped owner finalizers can fail after the verdict was formed.
        return enteredOwnerScope ? reported.pipe(guardRemovalAuthority) : reported;
      }),
    );
  });
  return {
    mutate,
    ...makeTargetReads({ bucket, locks, capabilities }),
    ...makeTargetUses({ bucket, locks, capabilities }),
    ...makeTargetAdministration(bucket),
    quote: makeTargetQuote({ bucket, locks, capabilities }),
  };
});
