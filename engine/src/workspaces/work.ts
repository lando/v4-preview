import { Cause, Clock, Effect, Exit, Option } from "effect";
import { attemptActivation, finishFailedActivation, startFailed } from "./activation-failure.ts";
import type { AdmissionInput, CreatePreparation } from "./admission.ts";
import type {
  RemovalGuard,
  StepCommand,
  WorkspaceCapabilityError,
  WorkspaceGitCapability,
  WorkspaceLifecycleCapability,
  WorkspaceObservation,
} from "./capabilities.ts";
import {
  type TargetBucket,
  confirmStep,
  journalInvariant,
  prepareStep,
  recordRemovalAbsence,
} from "./journal.ts";
import { failureError, receipt, uncertain } from "./receipts.ts";
import { finish, quiesced, stopped } from "./settlement.ts";
import type { TargetJournal, TargetWorkspace, WorkspaceStep } from "./state.ts";
import type { TargetLocks } from "./target-locks.ts";
import { type Workflow, isGuardedStep, workflowSteps } from "./target-workflow.ts";
import {
  commitWorkReceipt,
  failWorkCause,
  finishFailedStep,
  hasStateStoreFailure,
  primaryStepFailure,
  reportsObservationFailure,
} from "./work-failure.ts";

export type WorkContext = {
  readonly bucket: TargetBucket;
  readonly lifecycle: WorkspaceLifecycleCapability;
  readonly git?: WorkspaceGitCapability;
  readonly locks?: TargetLocks;
  readonly input: AdmissionInput;
  readonly requireWorkspaceTrust: boolean;
  readonly agentAllowed: boolean;
  readonly preparation?: CreatePreparation;
  readonly removal?: RemovalGuard;
  readonly warnings: readonly string[];
};

const removalAllows = (workflow: Workflow, step: WorkspaceStep, guard: RemovalGuard | undefined) => {
  if (isGuardedStep(step)) {
    return (
      workflow.kind === "remove" &&
      guard?._tag === "Inspected" &&
      guard.inspectionDigest === workflow.inspectionDigest
    );
  }
  return (
    (workflow.kind !== "removeAbsent" && workflow.kind !== "removeAbsentAfterDestroy") ||
    (guard?._tag === "Absent" && guard.proofDigest === workflow.proofDigest)
  );
};

type Cursor = { readonly workspace: TargetWorkspace; readonly journal: TargetJournal };

const executeStep = Effect.fnUntraced(function* (context: WorkContext, cursor: Cursor, step: WorkspaceStep) {
  const { workspace, journal } = cursor;
  const uncertainStep = () => uncertain(receipt(context.input.intent, { journal }));
  const permitted = removalAllows(journal.workflow, step, context.removal);
  if (!permitted && (!isGuardedStep(step) || journal.pending === undefined)) return yield* uncertainStep();
  const entry = yield* prepareStep(context.bucket, workspace, {
    step,
    ...(isGuardedStep(step) && journal.workflow.kind === "remove"
      ? { guardDigest: journal.workflow.inspectionDigest }
      : {}),
  });
  const command = {
    workspace,
    entry,
    intent: context.input.intent,
    origin: context.input.origin,
    requireWorkspaceTrust: context.requireWorkspaceTrust,
    agentAllowed: context.agentAllowed,
    ...(context.preparation?.source === "quarantined" ? { quarantine: context.preparation.quarantine } : {}),
    ...(context.removal === undefined ? {} : { removal: context.removal }),
  } satisfies StepCommand<WorkspaceStep>;
  const run = Effect.fnUntraced(function* <S extends WorkspaceStep, A, E>(
    selected: S,
    evidenceFor: (value: StepCommand<S>) => ReturnType<WorkspaceLifecycleCapability["evidence"]>,
    attempt: (value: StepCommand<S>) => Effect.Effect<A, E>,
  ) {
    const narrowed = { ...command, entry: { ...entry, step: selected } };
    if (journal.pending !== undefined) {
      const evidence = yield* Effect.scoped(evidenceFor(narrowed));
      switch (evidence.outcome) {
        case "complete":
          return { kind: "complete", completed: evidence.completed } as const;
        case "unknown":
          return yield* uncertainStep();
        case "not-applied":
          break;
      }
    }
    const source = context.preparation?.source;
    if (!permitted || (selected === "import" && (source === undefined || source === "recorded"))) {
      return yield* uncertainStep();
    }
    return yield* attempt(narrowed);
  });
  const runOrdinary = <S extends Exclude<WorkspaceStep, "activate">>(
    selected: S,
    adapter: {
      readonly perform: (value: StepCommand<S>) => ReturnType<WorkspaceGitCapability["perform"]>;
      readonly evidence: (value: StepCommand<S>) => ReturnType<WorkspaceLifecycleCapability["evidence"]>;
    },
  ) =>
    run(selected, adapter.evidence, (narrowed) =>
      Effect.scoped(adapter.perform(narrowed)).pipe(
        Effect.map((completed) => ({ kind: "complete", completed }) as const),
        Effect.catchCause((cause) => {
          const primary = primaryStepFailure(cause);
          if (
            selected !== "destroy" ||
            primary?._tag !== "WorkspaceRemoveRefusedError" ||
            primary.reason !== "changed" ||
            Cause.hasDies(cause) ||
            Cause.hasInterrupts(cause)
          )
            return Effect.failCause(cause);
          return Effect.succeed({
            kind: "changed" as const,
            cause,
            evidence: Effect.scoped(Effect.suspend(() => adapter.evidence(narrowed))),
          });
        }),
      ),
    );
  const action: Effect.Effect<
    Effect.Success<ReturnType<typeof runOrdinary>> | Effect.Success<ReturnType<typeof attemptActivation>>,
    WorkspaceCapabilityError
  > =
    step === "activate"
      ? run(step, context.lifecycle.evidence, (command) =>
          attemptActivation(context.lifecycle.perform(command)),
        )
      : step === "import" || step === "clear-staging"
        ? context.git === undefined
          ? Effect.fail(journalInvariant())
          : runOrdinary(step, context.git)
        : runOrdinary(step, context.lifecycle);
  const result =
    context.input.intent.method === "create" && context.locks
      ? yield* context.locks.repository(
          workspace.repository.commonDir,
          step === "activate" ? "shared" : "exclusive",
          action,
        )
      : yield* action;
  if (result.kind !== "complete") return result;
  return {
    kind: "advanced",
    cursor: yield* confirmStep(context.bucket, workspace, {
      entry,
      completed: result.completed,
      now: yield* Clock.currentTimeMillis,
    }),
  } as const;
});

/** Locks surround this entire loop, but the bucket is only held for intent and evidence writes. */
export const perform = (context: WorkContext, initial: Cursor) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      let cursor = initial;
      const result = yield* Effect.exit(
        restore(
          Effect.gen(function* () {
            while (true) {
              const { journal, workspace } = cursor;
              const step = workflowSteps(journal.workflow)[journal.completed.length];
              if (step === undefined) break;
              if (step === "prune" && journal.pending === undefined && context.removal?._tag === "Absent") {
                cursor = {
                  workspace,
                  journal: yield* recordRemovalAbsence(
                    context.bucket,
                    workspace,
                    context.removal.proofDigest,
                  ),
                };
                continue;
              }
              const stepResult = yield* executeStep(context, cursor, step);
              if (stepResult.kind !== "advanced") return stepResult;
              cursor = stepResult.cursor;
            }
          }),
        ),
      );
      const { workspace, journal } = cursor;
      const { intent } = context.input;
      // The journal proves progress, not current authorization to resume.
      const pending = receipt(intent, { journal, warnings: context.warnings, access: "inspect" });
      const attempted = Exit.isSuccess(result) ? result.value : undefined;
      const changed = attempted?.kind === "changed" ? attempted : undefined;
      const stepCause = Exit.isFailure(result) ? result.cause : changed?.cause;
      const cause = stepCause ?? attempted?.cause;
      if (cause !== undefined && hasStateStoreFailure(cause)) return yield* failWorkCause(cause, pending);
      const proof = changed === undefined ? undefined : yield* Effect.exit(restore(changed.evidence));
      const { method } = intent;
      const observed =
        method === "remove"
          ? Exit.succeed(Option.none<WorkspaceObservation>())
          : yield* Effect.exit(
              restore(
                Effect.scoped(context.lifecycle.observe(workspace)).pipe(Effect.timeoutOption("5 seconds")),
              ),
            );
      const observation: WorkspaceObservation =
        Exit.isSuccess(observed) && Option.isSome(observed.value)
          ? observed.value.value
          : { runtime: "unknown" };
      const proofFailure = proof !== undefined && Exit.isFailure(proof) ? proof.cause : undefined;
      const observationFailure = proofFailure ?? (Exit.isFailure(observed) ? observed.cause : undefined);
      if (observationFailure !== undefined && hasStateStoreFailure(observationFailure)) {
        if (cause !== undefined) return yield* failWorkCause(cause, pending, observationFailure);
        return yield* failWorkCause(observationFailure, pending);
      }
      const outcome = { state: observation, failure: observationFailure };
      if (attempted?.kind === "activation-failed")
        return yield* finishFailedActivation(attempted, outcome, { ...context, workspace, pending });
      if (stepCause !== undefined)
        return yield* finishFailedStep(stepCause, outcome, {
          ...context,
          workspace,
          pending,
          changedBeforeDeletion:
            proof !== undefined && Exit.isSuccess(proof) && proof.value.outcome === "not-applied",
        });
      const complete =
        method === "remove" ||
        (method === "stop" ? quiesced(observation) : observation.runtime === "running");
      const failure =
        (method === "create" || method === "start") && stopped(observation) ? startFailed : undefined;
      const write = finish(context.bucket, workspace, {
        warnings: context.warnings,
        ...(failure !== undefined ? { failure } : complete ? {} : { checkpoint: { observation } }),
      });
      const value = yield* commitWorkReceipt(write, { pending, observationFailure });
      if (observationFailure !== undefined && reportsObservationFailure(observationFailure))
        return yield* failWorkCause(observationFailure, value);
      if (failure !== undefined) return yield* failureError(failure, value);
      return complete ? value : yield* uncertain(value);
    }),
  );
