import { randomUUID } from "node:crypto";
import { StateStoreError } from "@lando/sdk/errors";
import type { StateBucket, StateWrite } from "@lando/sdk/services";
import { Effect } from "effect";
import { save } from "./admission.ts";
import type { CompletedStep } from "./capabilities.ts";
import { iso } from "./receipts.ts";
import { currentRequestIn, workspaceIn } from "./selectors.ts";
import {
  type JournalEntry,
  type TargetJournal,
  type TargetRequest,
  type TargetState,
  type TargetWorkspace,
  targetRequestTransitions,
  targetWorkspaceTransitions,
} from "./state.ts";
import { workflowSteps } from "./target-workflow.ts";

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

export const prepareStep = (
  bucket: TargetBucket,
  item: TargetWorkspace,
  planned: Pick<JournalEntry, "step" | "guardDigest">,
) =>
  changeInFlight(bucket, item, ({ state, workspace, request, journal }) =>
    Effect.gen(function* () {
      if (workflowSteps(journal.workflow)[journal.completed.length] !== planned.step)
        return yield* journalInvariant();
      const pending = journal.pending;
      if (pending) {
        if (pending.step !== planned.step) return yield* journalInvariant();
        return { _tag: "Keep", result: pending };
      }
      yield* requestEdge("journal", journal.state);
      const entry: JournalEntry = { ...planned, token: randomUUID() };
      return {
        _tag: "Set",
        value: save(
          state,
          { ...request, result: { ...journal, pending: entry } },
          yield* move(workspace, "journal"),
        ),
        result: entry,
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
