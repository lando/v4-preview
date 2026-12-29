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
import { offerIn } from "./selectors.ts";
import { openWorkspaceTarget } from "./state.ts";
import { makeTargetAdministration } from "./target-administration.ts";
import { makeTargetLocks } from "./target-locks.ts";
import {
  type PreflightEvidence,
  failPreflightWithReceipt,
  prepareExisting,
  rejectPreflight,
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
    return yield* Effect.gen(function* () {
      const initial = yield* getState(bucket, input);
      const prior = lookup(initial, input);
      preflight = prior;
      if (prior._tag === "Replay" || prior._tag === "Failed") return yield* respond(prior, input);
      const early = precheckEligibility(initial, input, { found: prior, phase: "transfer" });
      const { lifecycle, git, sampleHeadroom, resolveAgent } = capabilities;
      const missing =
        !lifecycle ||
        ((intent.method === "create" || intent.method === "remove") && !git) ||
        ((intent.method === "create" || intent.method === "start") && !sampleHeadroom) ||
        (intent.method === "create" && intent.agent !== undefined && !resolveAgent);
      if (early?.tag === "machine" && (prior._tag === "Resume" || !missing))
        return yield* storeRefusal(bucket, input, { failure: early, warnings: [] });
      if (missing)
        return yield* unavailableRequest(intent, prior._tag === "Resume" ? prior.journal : undefined);
      const admissionSample =
        intent.method === "create" || intent.method === "start" ? sampleHeadroom : undefined;
      const reconciliation = { bucket, locks, lifecycle, bounded: intent.method === "start" };
      const otherWarnings = yield* reconcileOthers(reconciliation, intent.workspaceId);
      const attempt = yield* locks.workspace(
        intent.workspaceId,
        "exclusive",
        Effect.scoped(
          Effect.gen(function* () {
            let before = yield* getState(bucket, input);
            let found = lookup(before, input);
            preflight = found;
            if (found._tag === "Replay" || found._tag === "Failed") return yield* respond(found, input);
            const workspace = found.workspace;
            const visit = workspace && (yield* reconcileWorkspace(reconciliation, before, workspace));
            const warnings =
              visit?.warning && !otherWarnings.includes("reconcile-failed")
                ? [...otherWarnings, "reconcile-failed"]
                : otherWarnings;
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
            const sampled = yield* Effect.exit(
              sampleForAdmission(admissionSample, needsClaim(intent, found, phase)),
            );
            if (Exit.isFailure(sampled))
              return yield* rejectPreflight(bucket, input, { cause: sampled.cause, found, warnings });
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
                      intent.agent !== undefined && resolveAgent
                        ? resolveAgent(repository, intent.agent)
                        : Effect.void,
                    ),
                  )
                : Effect.succeed(undefined),
            );
            if (Exit.isFailure(preparationResult))
              return yield* rejectPreflight(bucket, input, {
                cause: preparationResult.cause,
                found,
                warnings,
              });
            const preparation = preparationResult.value;
            const insideRepo = Effect.gen(function* () {
              const ready = yield* beforeStartApproval(reconciliation, input, { found, state, warnings });
              preflight = ready;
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
              if (Exit.isFailure(checked))
                return yield* rejectPreflight(bucket, input, {
                  cause: checked.cause,
                  found: ready,
                  warnings,
                });
              const admission = yield* Effect.exit(
                admit(bucket, input, {
                  start: { lifecycle, state, workspace: ready.workspace },
                  sampleHeadroom: admissionSample,
                  warnings,
                  ...(preparation === undefined ? {} : { preparation }),
                  ...(checked.value === undefined ? {} : { removal: checked.value }),
                }),
              );
              if (Exit.isFailure(admission))
                return yield* rejectPreflight(bucket, input, {
                  cause: admission.cause,
                  found: ready,
                  warnings,
                });
              // Admission handed off; work reports its own progress.
              preflight = undefined;
              const result = admission.value;
              if (result._tag !== "Work") return yield* respond(result, input);
              // Quiescence can satisfy a stop that need not dispatch, but cannot resolve an outstanding token.
              if (
                intent.method === "stop" &&
                (workspace?.state === "stopped" ||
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
                  ...(checked.value === undefined ? {} : { removal: checked.value }),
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
    }).pipe(Effect.catchCause((cause) => failPreflightWithReceipt(cause, input, preflight)));
  });
  return {
    mutate,
    ...makeTargetReads({ bucket, locks, capabilities }),
    ...makeTargetUses({ bucket, locks, capabilities }),
    ...makeTargetAdministration(bucket),
    quote: makeTargetQuote({ bucket, locks, capabilities }),
  };
});
