import { Clock, Effect } from "effect";
import {
  type AdmissionInput,
  type AdmissionResult,
  type CreatePreparation,
  type Lookup,
  invalidState,
  lookup,
  needsClaim,
  precheckEligibility,
  save,
} from "./admission.ts";
import type {
  RemovalGuard,
  WorkspaceLifecycleCapability,
  WorkspaceTargetCapabilities,
  WorkspaceTargetError,
} from "./capabilities.ts";
import { capacity, capacityWarnings, requestedClaim, sampleForAdmission } from "./capacity.ts";
import { expiryDue } from "./expiry.ts";
import { type TargetBucket, journalInvariant, move, requestEdge } from "./journal.ts";
import { info, iso, receipt } from "./receipts.ts";
import {
  type StartCandidate,
  type StartProof,
  type StartRecheck,
  observeStartAdmission,
  settleExpiredStart,
  startBusy,
} from "./reconcile.ts";
import { reconcileRecord, refreshExpiry } from "./settlement.ts";
import {
  type TargetJournal,
  type TargetRequest,
  type TargetState,
  type TargetWorkspace,
  targetWorkspaceTransitions,
} from "./state.ts";
import { getState, refuse } from "./target-response.ts";
import type { Workflow } from "./target-workflow.ts";

const chooseWorkflow = (
  intent: AdmissionInput["intent"],
  options: {
    readonly preparation?: CreatePreparation;
    readonly removal?: RemovalGuard;
  },
): Workflow | undefined => {
  switch (intent.method) {
    case "create":
      return { kind: options.preparation?.source === "quarantined" ? "createWithImport" : "create" };
    case "start":
    case "stop":
      return { kind: intent.method };
    case "remove":
      switch (options.removal?._tag) {
        case "Inspected":
          return { kind: "remove", inspectionDigest: options.removal.inspectionDigest };
        case "Absent":
          return { kind: "removeAbsent", proofDigest: options.removal.proofDigest };
        case undefined:
          return undefined;
      }
  }
};

type AdmissionOptions = {
  readonly sampleHeadroom: WorkspaceTargetCapabilities["sampleHeadroom"];
  readonly start?: StartCandidate;
  readonly preparation?: CreatePreparation;
  readonly removal?: RemovalGuard;
  readonly warnings: readonly string[];
};
const admitOnce = Effect.fnUntraced(function* (
  bucket: TargetBucket,
  input: AdmissionInput,
  options: AdmissionOptions & { readonly startProof?: StartProof | undefined },
) {
  return yield* bucket.mutate<AdmissionResult | StartRecheck, WorkspaceTargetError>((state) =>
    Effect.gen(function* () {
      if (state === null)
        return {
          _tag: "Keep",
          result: { _tag: "Failed", failure: { tag: "machine", reason: "installation-mismatch" } },
        };
      const found = lookup(state, input);
      if (found._tag === "Replay" || found._tag === "Failed") return { _tag: "Keep", result: found };
      const eligibility = precheckEligibility(state, input, { found, phase: "admit" });
      // A held checkpoint can still report sampler unavailability if its offer was revoked during approval.
      const denial = eligibility?.tag === "machine" ? eligibility.denial : undefined;
      if (eligibility && !(found._tag === "Resume" && found.workspace.held && denial === "revoked"))
        return refuse(state, input, eligibility, {
          found,
          now: yield* Clock.currentTimeMillis,
          warnings: [...options.warnings, ...capacityWarnings(state, {})],
        });
      // Keep the OS sample and pending claims on the same side of concurrent settlement.
      const { intent } = input;
      const { method } = intent;
      const previous = found.workspace;
      const claimRequired = needsClaim(intent, found, "admit");
      const sample = yield* sampleForAdmission(options.sampleHeadroom, claimRequired);
      const warnings = [...options.warnings, ...capacityWarnings(state, sample)];
      const now = yield* Clock.currentTimeMillis;
      const claim = previous?.claim ?? requestedClaim(state, intent, sample);
      const failure =
        eligibility ?? (claimRequired ? capacity(state, sample, claim, previous?.id) : undefined);
      if (failure !== undefined) return refuse(state, input, failure, { found, now, warnings });
      const refresh = method === "start" && previous?.state === "running";
      if (refresh) {
        const candidate = options.startProof;
        const proof =
          candidate?.id === previous.id && candidate.generation === previous.generation
            ? candidate
            : undefined;
        const recheck = expiryDue(previous, now)
          ? ({ reason: "expiry" } as const)
          : proof?.reason === "stopped"
            ? ({ reason: "stopped", observation: proof.observation } as const)
            : undefined;
        if (recheck !== undefined)
          return {
            _tag: "Keep",
            result: {
              ...recheck,
              _tag: "StartRecheck",
              workspace: previous,
              installationId: state.installationId,
              warnings,
            },
          };
        if (proof?.reason !== "running") return yield* startBusy(input, warnings);
      }
      const generation = found._tag === "Resume" ? found.journal.generation : (previous?.generation ?? 0) + 1;
      if (!Number.isSafeInteger(generation))
        return refuse(state, input, invalidState, { found, now, warnings });
      const workflow = found._tag === "Resume" ? found.journal.workflow : chooseWorkflow(intent, options);
      if (workflow === undefined) return yield* journalInvariant();
      const journal: TargetJournal = {
        ...(found._tag === "Resume" ? found.journal : { generation, workflow, completed: [] }),
        state: "in-flight",
      };
      const request: TargetRequest = { intent, digest: input.digest, result: journal };
      if (previous === undefined) {
        const edge = targetWorkspaceTransitions.step("create", "absent");
        if (
          method !== "create" ||
          claim === undefined ||
          options.preparation === undefined ||
          edge._tag !== "Advance" ||
          edge.to === "absent"
        )
          return yield* journalInvariant();
        const workspace: TargetWorkspace = {
          id: intent.workspaceId,
          name: intent.name,
          scope: intent.scope,
          machine: intent.machine.alias,
          repository: options.preparation.repository,
          commit: intent.commit,
          ...(intent.agent === undefined ? {} : { sandbox: intent.agent }),
          ...(intent.ttlMs === undefined ? {} : { ttlMs: intent.ttlMs }),
          claim,
          generation,
          held: true,
          state: edge.to,
          currentRequest: intent.requestId,
          updatedAt: iso(now),
        };
        yield* requestEdge("admit", "absent");
        return {
          _tag: "Set",
          value: save(state, request, workspace),
          result: { _tag: "Work", workspace, journal, warnings },
        };
      }
      const workspace = {
        ...(yield* move(previous, refresh ? "refresh" : method)),
        currentRequest: intent.requestId,
        generation,
        updatedAt: iso(now),
        held: previous.held || method === "create" || method === "start",
        ...(method === "start" && intent.ttlMs !== undefined ? { ttlMs: intent.ttlMs } : {}),
      };
      if (refresh) {
        yield* requestEdge("settle", "absent");
        const updated = refreshExpiry(workspace, now);
        const value = receipt(intent, { workspace: info(updated, { now }), warnings });
        return {
          _tag: "Set",
          value: save(
            state,
            { ...request, result: { state: "settled", verdict: "refreshed", receipt: value } },
            updated,
          ),
          result: { _tag: "Replay", verdict: "refreshed", value },
        };
      }
      yield* requestEdge("admit", found._tag === "Resume" ? found.journal.state : "absent");
      return {
        _tag: "Set",
        value: save(state, request, workspace),
        result: { _tag: "Work", workspace, journal, warnings },
      };
    }),
  );
});

/** The repository lock is already held. Don't approve an expired run as a running refresh. */
export const beforeStartApproval = Effect.fnUntraced(function* (
  context: { readonly bucket: TargetBucket; readonly lifecycle: WorkspaceLifecycleCapability },
  input: AdmissionInput,
  details: {
    readonly state: TargetState;
    readonly found: Extract<Lookup, { _tag: "New" | "Resume" }>;
    readonly warnings: readonly string[];
  },
) {
  const { found } = details;
  const { workspace } = found;
  if (
    input.intent.method !== "start" ||
    workspace?.state !== "running" ||
    !expiryDue(workspace, yield* Clock.currentTimeMillis)
  )
    return found;
  yield* settleExpiredStart(context, input, {
    workspace,
    installationId: details.state.installationId,
    warnings: details.warnings,
  });
  const ready = lookup(yield* getState(context.bucket, input), input);
  return ready._tag === "New" ? ready : yield* journalInvariant();
});

export const admit = Effect.fnUntraced(function* (
  bucket: TargetBucket,
  input: AdmissionInput,
  options: AdmissionOptions,
) {
  const { start } = options;
  const startProof = yield* observeStartAdmission(start, input);
  const first = yield* admitOnce(bucket, input, { ...options, startProof });
  if (first._tag !== "StartRecheck") return first;
  if (start === undefined) return yield* startBusy(input, first.warnings);
  // Reconcile outside the bucket lock; the workspace and repository locks still cover admission.
  switch (first.reason) {
    case "expiry":
      yield* settleExpiredStart({ bucket, lifecycle: start.lifecycle }, input, first);
      break;
    case "stopped":
      yield* reconcileRecord(bucket, first.workspace, first.observation);
      break;
  }
  const retried = yield* admitOnce(bucket, input, options);
  return retried._tag === "StartRecheck" ? yield* journalInvariant() : retried;
});
