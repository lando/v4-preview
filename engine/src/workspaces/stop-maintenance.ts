import { randomUUID } from "node:crypto";
import { Clock, Effect, Option } from "effect";
import { type AdmissionInput, lookup } from "./admission.ts";
import type { StepCommand, WorkspaceLifecycleCapability, WorkspaceObservation } from "./capabilities.ts";
import type { WorkspaceIntent } from "./intent.ts";
import { type TargetBucket, journalInvariant, move } from "./journal.ts";
import { markPreflightEvidence } from "./preflight-evidence.ts";
import { iso } from "./receipts.ts";
import { workspaceIn } from "./selectors.ts";
import { clearExpiry, quiesced } from "./settlement.ts";
import { type TargetState, type TargetWorkspace, targetStopTransitions } from "./state.ts";

type StopPurpose =
  | {
      readonly kind: "expiry";
      readonly expiresAtMs: number;
      readonly installationId: TargetState["installationId"];
    }
  | {
      readonly kind: "remove";
      readonly input: AdmissionInput & { readonly intent: Extract<WorkspaceIntent, { method: "remove" }> };
      readonly policy: Pick<StepCommand<"stop">, "requireWorkspaceTrust" | "agentAllowed">;
    };
type StopTarget = { readonly workspace: TargetWorkspace; readonly purpose: StopPurpose };
type StopOperation =
  | { readonly kind: "prepare" | "rotate"; readonly token: string }
  | { readonly kind: "confirm" | "retryUnapplied" | "settle" | "settleProven" };

const stopIn = ({ workspace, purpose }: StopTarget) =>
  purpose.kind === "expiry" ? workspace.expiryStop : workspace.removalStop;

const changeStop = Effect.fnUntraced(function* (
  bucket: TargetBucket,
  target: StopTarget,
  operation: StopOperation,
) {
  const now = yield* Clock.currentTimeMillis;
  const { purpose, workspace: expected } = target;
  return yield* bucket.mutate((state) =>
    Effect.gen(function* () {
      const workspace = state && workspaceIn(state, expected.id);
      if (
        !state ||
        !workspace ||
        workspace.generation !== expected.generation ||
        workspace.currentRequest !== expected.currentRequest
      )
        return yield* journalInvariant();
      if (purpose.kind === "expiry") {
        if (workspace.expiresAtMs !== purpose.expiresAtMs) return yield* journalInvariant();
      } else {
        const found = lookup(state, purpose.input);
        if (
          found._tag !== "Resume" ||
          found.journal.state !== "checkpoint" ||
          workspace.currentRequest !== purpose.input.intent.requestId
        )
          return yield* journalInvariant();
      }
      const previous = stopIn(target);
      const current = stopIn({ workspace, purpose });
      if (current?.token !== previous?.token || current?.phase !== previous?.phase) {
        return yield* journalInvariant();
      }
      const edge = targetStopTransitions.step(operation.kind, current?.phase ?? "absent");
      if (edge._tag === "Illegal") return yield* journalInvariant();
      if (edge._tag === "Settled") return { _tag: "Keep", result: workspace };
      const next = yield* move(
        workspace,
        purpose.kind === "remove"
          ? "accountPartial"
          : edge.to === "absent"
            ? "completeStop"
            : "maintainExpiry",
      );
      let updated: TargetWorkspace;
      if (edge.to === "absent") {
        const { removalStop: _stop, ...stable } = purpose.kind === "expiry" ? clearExpiry(next) : next;
        updated = { ...stable, held: false, updatedAt: iso(now) };
      } else {
        const token = "token" in operation ? operation.token : current?.token;
        if (token === undefined) return yield* journalInvariant();
        const stop = { token, generation: next.generation, phase: edge.to };
        updated =
          purpose.kind === "expiry"
            ? { ...next, expiryStop: { ...stop, expiresAtMs: purpose.expiresAtMs }, held: true }
            : { ...next, removalStop: { ...stop, requestId: next.currentRequest }, held: true };
      }
      return {
        _tag: "Set",
        value: {
          ...state,
          workspaces: state.workspaces.map((row) => (row.id === updated.id ? updated : row)),
        },
        result: updated,
      };
    }),
  );
});

const stopCommand = ({ workspace, purpose }: StopTarget, token: string): StepCommand<"stop"> => {
  const entry = { step: "stop", token } as const;
  if (purpose.kind === "remove") {
    return {
      entry,
      workspace,
      intent: purpose.input.intent,
      origin: purpose.input.origin,
      ...purpose.policy,
    };
  }
  return {
    entry,
    workspace,
    intent: {
      method: "stop",
      name: workspace.name,
      generation: workspace.generation,
      requestId: `expiry-${token}`,
      workspaceId: workspace.id,
      scope: workspace.scope,
      machine: { alias: workspace.machine, installationId: purpose.installationId },
    },
    origin: { origin: "native", surface: "cli" },
    requireWorkspaceTrust: false,
    agentAllowed: false,
  };
};

/** The caller holds the exclusive workspace lock and the appropriate repository lock. */
export const maintainStop = Effect.fnUntraced(function* (
  { bucket, lifecycle }: { readonly bucket: TargetBucket; readonly lifecycle: WorkspaceLifecycleCapability },
  target: StopTarget,
  observation: WorkspaceObservation,
) {
  const { workspace, purpose } = target;
  const prior = stopIn(target);
  if (observation.runtime === "unknown" && prior?.phase !== "pending") return undefined;
  if (prior?.phase !== "pending" && quiesced(observation)) {
    if (purpose.kind === "expiry" || prior !== undefined || workspace.held)
      yield* changeStop(bucket, target, { kind: "settle" });
    return observation;
  }
  // Confirmation on this visit is never a reason to rotate. Only a later running observation is.
  if (prior?.phase === "confirmed" && observation.runtime !== "running") return undefined;

  const pending = prior?.phase === "pending" ? prior : undefined;
  const token = pending?.token ?? randomUUID();
  const prepared = pending
    ? workspace
    : yield* changeStop(bucket, target, { kind: prior === undefined ? "prepare" : "rotate", token });
  const attempt = { workspace: prepared, purpose };
  const command = stopCommand(attempt, token);
  const proof =
    pending === undefined ? undefined : yield* Effect.scoped(lifecycle.resolveMaintenanceStop(command));
  if (proof?.outcome === "unknown") return undefined;
  const observe = (item: TargetWorkspace) =>
    Effect.scoped(Effect.suspend(() => lifecycle.observe(item))).pipe(
      Effect.timeoutOption("5 seconds"),
      markPreflightEvidence,
    );
  if (proof?.outcome === "not-applied") {
    // Resolution can span a restart; the probe made before it cannot release the claim.
    const observed = yield* observe(prepared);
    if (Option.isNone(observed) || observed.value.runtime === "unknown") return undefined;
    if (quiesced(observed.value)) {
      yield* changeStop(bucket, attempt, { kind: "settleProven" });
      return observed.value;
    }
    yield* changeStop(bucket, attempt, { kind: "retryUnapplied" });
  }
  const completed =
    proof?.outcome === "complete" ? proof.completed : yield* Effect.scoped(lifecycle.perform(command));
  if (completed.step !== "stop") return yield* journalInvariant();
  const confirmed = yield* changeStop(bucket, attempt, { kind: "confirm" });
  const observed = yield* observe(confirmed);
  if (Option.isNone(observed) || !quiesced(observed.value)) return undefined;
  yield* changeStop(bucket, { ...attempt, workspace: confirmed }, { kind: "settle" });
  return observed.value;
});
