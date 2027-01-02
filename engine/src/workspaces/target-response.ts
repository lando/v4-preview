import type { WorkspaceReceipt } from "@lando/sdk/schema";
import type { StateWrite } from "@lando/sdk/services";
import { Clock, Effect } from "effect";
import { type AdmissionInput, type Lookup, authorize, lookup, save } from "./admission.ts";
import type { WorkspaceTargetError } from "./capabilities.ts";
import { type TargetBucket, journalInvariant } from "./journal.ts";
import { contention, failureError, info, receipt, recoveryAccess } from "./receipts.ts";
import type { TargetFailure, TargetState } from "./state.ts";
import type { TargetLocks } from "./target-locks.ts";

const missingInstallation = { tag: "machine", reason: "installation-mismatch" } as const;

export const getState = Effect.fnUntraced(function* (bucket: TargetBucket, input: AdmissionInput) {
  const value = yield* bucket.get;
  if (!value) return yield* failureError(missingInstallation, receipt(input.intent));
  return value;
});

export const respond = (result: Extract<Lookup, { _tag: "Failed" | "Replay" }>, input: AdmissionInput) => {
  if (result._tag === "Failed") {
    return Effect.flatMap(Clock.currentTimeMillis, (now) => {
      const workspace = result.workspace && info(result.workspace, { now });
      return Effect.fail(failureError(result.failure, receipt(input.intent, workspace && { workspace })));
    });
  }
  switch (result.verdict) {
    case "succeeded":
    case "refreshed":
      return Effect.succeed(result.value);
    case "refused":
    case "failed":
      return Effect.fail(failureError(result.failure, result.value));
  }
};

type Unsettled = Extract<Lookup, { _tag: "New" | "Resume" }>;
type RefusalDetails = { readonly now: number; readonly warnings: readonly string[] };

const refusalReceipt = (
  state: TargetState,
  { intent, origin }: AdmissionInput,
  options: RefusalDetails & { readonly found: Unsettled; readonly machineDenial: boolean },
) => {
  const { found, machineDenial, now, warnings } = options;
  const item = found.workspace;
  const detailed = receipt(intent, {
    ...(item && item.name === intent.name && (intent.method !== "create" || found._tag === "Resume")
      ? { workspace: info(item, { now }) }
      : {}),
    ...(found._tag === "Resume" ? { journal: found.journal } : {}),
    warnings,
    access: !machineDenial
      ? recoveryAccess(state, intent)
      : authorize(state, { origin, scope: intent.scope, retirement: true })
        ? "inspect"
        : "retire",
  });
  // A machine denial may report a matching checkpoint, without exposing project details.
  const { workspace: _workspace, warnings: _warnings, ...detailFree } = detailed;
  return machineDenial ? detailFree : detailed;
};

export const refuse = (
  state: TargetState,
  input: AdmissionInput,
  failure: TargetFailure,
  options: RefusalDetails & { readonly found: Lookup },
): StateWrite<TargetState, Extract<Lookup, { _tag: "Replay" | "Failed" }>> => {
  const found = options.found;
  if (found._tag === "Replay" || found._tag === "Failed") return { _tag: "Keep", result: found };
  const { intent } = input;
  const value = refusalReceipt(state, input, { ...options, found, machineDenial: failure.tag === "machine" });
  const result = { _tag: "Replay", verdict: "refused", value, failure } as const;
  if (found._tag === "Resume") {
    return { _tag: "Keep", result };
  }
  return {
    _tag: "Set",
    value: save(state, {
      intent,
      digest: input.digest,
      result: { state: "settled", verdict: "refused", receipt: value, failure },
    }),
    result,
  };
};

type RefusalAnswer =
  | { readonly kind: "live"; readonly value: WorkspaceReceipt }
  | { readonly kind: "authoritative"; readonly result: Extract<Lookup, { _tag: "Replay" | "Failed" }> };
type RefusalOptions = { readonly failure: TargetFailure; readonly warnings: readonly string[] };

export const recordRefusal = Effect.fnUntraced(function* (
  bucket: TargetBucket,
  input: AdmissionInput,
  { failure, warnings }: RefusalOptions,
) {
  const now = yield* Clock.currentTimeMillis;
  return yield* bucket.mutate((state): Effect.Effect<StateWrite<TargetState, RefusalAnswer>> => {
    if (state === null)
      return Effect.succeed({
        _tag: "Keep",
        result: { kind: "authoritative", result: { _tag: "Failed", failure: missingInstallation } },
      });
    const found = lookup(state, input);
    const write = refuse(state, input, failure, { found, now, warnings });
    const result = write.result;
    return Effect.succeed({
      ...write,
      result:
        (found._tag === "New" || found._tag === "Resume") &&
        result._tag === "Replay" &&
        result.verdict === "refused"
          ? { kind: "live", value: result.value }
          : { kind: "authoritative", result },
    });
  });
});

export const storeRefusal = (bucket: TargetBucket, input: AdmissionInput, options: RefusalOptions) =>
  Effect.flatMap(recordRefusal(bucket, input, options), (answer) =>
    answer.kind === "live"
      ? Effect.fail(failureError(options.failure, answer.value))
      : respond(answer.result, input),
  );

/** The caller holds the exclusive workspace lock, so only the offer can have changed since admission. */
export const checkpointReceipt = Effect.fnUntraced(function* (bucket: TargetBucket, input: AdmissionInput) {
  const state = yield* getState(bucket, input);
  const found = lookup(state, input);
  if (found._tag !== "Resume") return yield* journalInvariant();
  const now = yield* Clock.currentTimeMillis;
  return refusalReceipt(state, input, { found, now, warnings: [], machineDenial: false });
});

/** Another owner may be changing the workspace, so the receipt omits it and offers no superseding stop. */
export const respondContended = Effect.fnUntraced(function* (
  bucket: TargetBucket,
  input: AdmissionInput,
  context: {
    readonly transients: TargetLocks["transients"];
    readonly warnings: readonly string[];
    readonly onLookup: (found: Lookup) => void;
  },
) {
  const { intent } = input;
  const state = yield* getState(bucket, input);
  const found = lookup(state, input);
  context.onLookup(found);
  if (found._tag === "Replay" || found._tag === "Failed") return yield* respond(found, input);
  const journal = found._tag === "Resume" ? found.journal : undefined;
  return yield* contention(
    journal?.state === "in-flight" ? "in-progress" : "busy",
    {
      ...receipt(intent, {
        ...(journal === undefined ? {} : { journal }),
        warnings: context.warnings,
        access: recoveryAccess(state, intent),
      }),
      delivery: journal === undefined ? "unknown" : "unfinished",
    },
    yield* context.transients.counts(intent.workspaceId),
  );
});

/** Read the current request without taking the bucket lock. */
export const unavailabilityReceipt = Effect.fnUntraced(function* (
  bucket: TargetBucket,
  input: AdmissionInput,
  warnings: readonly string[],
): Effect.fn.Return<RefusalAnswer, WorkspaceTargetError> {
  const state = yield* getState(bucket, input);
  const found = lookup(state, input);
  if (found._tag === "Failed" || found._tag === "Replay") return { kind: "authoritative", result: found };
  if (found._tag === "New")
    return { kind: "live", value: { ...receipt(input.intent), delivery: "undelivered" } };
  const now = yield* Clock.currentTimeMillis;
  return {
    kind: "live",
    value: refusalReceipt(state, input, { found, now, warnings, machineDenial: false }),
  };
});
