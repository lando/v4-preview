import { randomUUID } from "node:crypto";
import { StateStoreError } from "@lando/sdk/errors";
import type { StateBucket, StateWrite } from "@lando/sdk/services";
import { Effect } from "effect";
import { save } from "./admission.ts";
import type { CompletedStep, RemovalGuard } from "./capabilities.ts";
import { iso } from "./receipts.ts";
import { currentRequestIn, workspaceIn } from "./selectors.ts";
import {
  type JournalEntry,
  type TargetJournal,
  type TargetRequest,
  type TargetState,
  type TargetWorkspace,
  type WorkspaceStep,
  targetRequestTransitions,
  targetWorkspaceTransitions,
} from "./state.ts";
import { isGuardedStep, workflowSteps } from "./target-workflow.ts";

export type TargetBucket = StateBucket<TargetState>;
type WorkspaceOperation = keyof typeof targetWorkspaceTransitions.edges;
type RequestOperation = keyof typeof targetRequestTransitions.edges;

export const journalInvariant = () =>
  new StateStoreError({
    reason: "decode",
    operation: "mutate",
    message: "The workspace journal no longer matches its workspace.",
    remediation: "Inspect workspace state before taking further action; do not remove the journal.",
  });

export const move = Effect.fnUntraced(function* (item: TargetWorkspace, operation: WorkspaceOperation) {
  const edge = targetWorkspaceTransitions.step(operation, item.state);
  if (edge._tag !== "Advance" || edge.to === "absent") return yield* journalInvariant();
  return { ...item, state: edge.to };
});

export const requestEdge = (
  operation: RequestOperation,
  state: TargetRequest["result"]["state"] | "absent",
) =>
  targetRequestTransitions.step(operation, state)._tag === "Advance"
    ? Effect.void
    : Effect.fail(journalInvariant());

export type InFlight = {
  readonly state: TargetState;
  readonly workspace: TargetWorkspace;
  readonly request: TargetRequest;
  readonly journal: TargetJournal;
};

export const changeInFlight = <A>(
  bucket: TargetBucket,
  expected: Pick<TargetWorkspace, "id" | "generation" | "currentRequest">,
  change: (value: InFlight) => Effect.Effect<StateWrite<TargetState, A>, StateStoreError>,
) =>
  bucket.mutate((state) =>
    Effect.gen(function* () {
      const workspace = state && workspaceIn(state, expected.id);
      if (
        !state ||
        !workspace ||
        workspace.generation !== expected.generation ||
        workspace.currentRequest !== expected.currentRequest
      )
        return yield* journalInvariant();
      const request = currentRequestIn(state, workspace);
      if (request?.result.state !== "in-flight") return yield* journalInvariant();
      return yield* change({ state, workspace, request, journal: request.result });
    }),
  );

type StepPreparation =
  | {
      readonly kind: "prepared";
      readonly entry: JournalEntry;
      readonly mode: "first" | "retry" | "evidence-only";
    }
  | { readonly kind: "changed-before-dispatch" }
  | { readonly kind: "blocked" };

export const prepareStep = (
  bucket: TargetBucket,
  item: TargetWorkspace,
  planned: { readonly step: WorkspaceStep; readonly removal: RemovalGuard | undefined },
) =>
  changeInFlight<StepPreparation>(bucket, item, ({ state, workspace, request, journal }) =>
    Effect.gen(function* () {
      const { step, removal } = planned;
      const { completed, pending, workflow } = journal;
      if (workflowSteps(workflow)[completed.length] !== step) return yield* journalInvariant();
      if (
        (workflow.kind === "removeAbsent" || workflow.kind === "removeAbsentAfterDestroy") &&
        (removal?._tag !== "Absent" || removal.proofDigest !== workflow.proofDigest)
      )
        return { _tag: "Keep", result: { kind: "blocked" } };
      const inspectionDigest = removal?._tag === "Inspected" ? removal.inspectionDigest : undefined;
      if (pending !== undefined) {
        if (pending.step !== step) return yield* journalInvariant();
        const mode =
          isGuardedStep(step) && pending.guardDigest !== inspectionDigest ? "evidence-only" : "retry";
        return { _tag: "Keep", result: { kind: "prepared", entry: pending, mode } };
      }
      // Bind fresh prune authority only after destroy is confirmed, before any prune token exists.
      const boundWorkflow =
        workflow.kind === "remove" &&
        step === "prune" &&
        completed.length === 1 &&
        completed[0] === "destroy" &&
        inspectionDigest !== undefined
          ? { ...workflow, inspectionDigest }
          : workflow;
      const guardDigest =
        isGuardedStep(step) && boundWorkflow.kind === "remove" ? boundWorkflow.inspectionDigest : undefined;
      if (guardDigest !== undefined && guardDigest !== inspectionDigest) {
        const kind =
          step === "destroy" && completed.length === 0 && removal !== undefined
            ? "changed-before-dispatch"
            : "blocked";
        return { _tag: "Keep", result: { kind } };
      }

      yield* requestEdge("journal", journal.state);
      const entry: JournalEntry = {
        step,
        token: randomUUID(),
        ...(guardDigest === undefined ? {} : { guardDigest }),
      };
      return {
        _tag: "Set",
        value: save(
          state,
          { ...request, result: { ...journal, workflow: boundWorkflow, pending: entry } },
          yield* move(workspace, "journal"),
        ),
        result: { kind: "prepared", entry, mode: "first" },
      };
    }),
  );

/** The only branch after admission: an owner proved absence after our confirmed destroy. */
export const recordRemovalAbsence = (bucket: TargetBucket, item: TargetWorkspace, proofDigest: string) =>
  changeInFlight(bucket, item, ({ state, workspace, request, journal }) =>
    Effect.gen(function* () {
      if (
        journal.workflow.kind !== "remove" ||
        journal.completed.length !== 1 ||
        journal.completed[0] !== "destroy" ||
        journal.pending !== undefined
      ) {
        return yield* journalInvariant();
      }
      yield* requestEdge("journal", journal.state);
      const result: TargetJournal = {
        ...journal,
        workflow: { ...journal.workflow, kind: "removeAbsentAfterDestroy", proofDigest },
      };
      return { _tag: "Set", value: save(state, { ...request, result }, workspace), result };
    }),
  );

export const confirmStep = (
  bucket: TargetBucket,
  item: TargetWorkspace,
  input: {
    readonly entry: JournalEntry;
    readonly completed: CompletedStep;
    readonly now: number;
  },
) =>
  changeInFlight(bucket, item, ({ state, workspace, request, journal }) =>
    Effect.gen(function* () {
      if (
        journal.pending?.token !== input.entry.token ||
        journal.pending.step !== input.entry.step ||
        input.entry.step !== input.completed.step
      ) {
        return yield* journalInvariant();
      }
      yield* requestEdge("journal", journal.state);
      const { pending: _pending, ...rest } = journal;
      const updated = { ...(yield* move(workspace, "journal")), updatedAt: iso(input.now) };
      const completed = input.completed;
      const result: TargetWorkspace =
        completed.step === "worktree"
          ? { ...updated, worktree: completed.worktree }
          : completed.step === "activate"
            ? {
                ...updated,
                activation: {
                  enforcement: completed.activation.enforcement,
                  trust: completed.activation.trust,
                  services: [...new Set(completed.activation.services)],
                },
                claim: {
                  cpus: updated.claim.cpus,
                  memoryBytes: updated.claim.memoryBytes,
                  ...(completed.activation.enforcement === "advisory"
                    ? { enforcement: "advisory", enforcementReason: "provider-unsupported" }
                    : { enforcement: "per-container" }),
                },
              }
            : updated;
      const advanced = { ...rest, completed: [...rest.completed, completed.step] };
      return {
        _tag: "Set",
        value: save(state, { ...request, result: advanced }, result),
        result: { workspace: result, journal: advanced },
      };
    }),
  );
