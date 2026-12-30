import { expect, test } from "bun:test";
import { mkdir, rename, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import {
  ProviderInternalError,
  StateStoreError,
  WorkspaceUnavailableError,
  WorkspaceUncertainError,
} from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";
import { fixture } from "./target-fixture.ts";

const ownerError = (operation: string) =>
  new ProviderInternalError({
    providerId: "test",
    operation,
    message: `Could not ${operation}.`,
    remediation: "Check the provider.",
  });

test.each([
  "activate",
  "worktree",
  "observation",
  "interruption",
  "unavailable step",
  "unavailable activation",
  "unknown step evidence",
] as const)("a failed settlement mutation retains the live %s failure and confirmed progress", (stage) =>
  Effect.gen(function* () {
    const operation = stage.startsWith("unavailable")
      ? new WorkspaceUnavailableError({
          reason: "prerequisite-missing",
          message: "The runtime adapter is missing.",
          remediation: "Restore the runtime adapter.",
        })
      : ownerError(stage);
    const activation = stage === "activate" || stage === "unavailable activation";
    const unknown = stage === "unknown step evidence";
    const interrupted = stage === "interruption";
    const cleanup = ownerError("clean up");
    const observation = ownerError("observe");
    const attempt = mergeFailure(Cause.fail(operation), Cause.fail(cleanup), "cleanup");
    let fault: Effect.Effect<void> | undefined;
    let attempted = false;
    const host = yield* fixture({
      uncertainEvidenceFor: (step) => {
        if (!unknown || step !== "activate") return false;
        attempted = true;
        return true;
      },
      before: ({ entry }) =>
        Effect.gen(function* () {
          if (unknown || stage === "observation" || entry.step !== (activation ? "activate" : "worktree"))
            return;
          attempted = true;
          if (interrupted) return yield* Effect.interrupt;
          return yield* Effect.failCause(attempt);
        }),
      after: ({ entry }) =>
        Effect.gen(function* () {
          if (stage === "observation" && entry.step === "activate") attempted = true;
          if (unknown && entry.step === "activate")
            return yield* new StateStoreError({
              reason: "io",
              operation: "confirm",
              remediation: "Inspect state.",
            });
        }),
      observe: () =>
        attempted && fault !== undefined
          ? fault.pipe(
              Effect.andThen(
                activation || interrupted || unknown
                  ? Effect.succeed({ runtime: "stopped", drained: true } as const)
                  : Effect.failCause(stage === "observation" ? attempt : Cause.fail(observation)),
              ),
            )
          : undefined,
    });
    const ledger = join(host.root, "workspaces", "target.json");
    const backup = `${ledger}.saved`;
    const intent = host.create("one");
    if (unknown) expect(yield* Effect.flip(host.run(intent))).toBeInstanceOf(StateStoreError);
    const result = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        fault = Effect.promise(async () => {
          await rename(ledger, backup);
          await mkdir(ledger);
        });
      }),
      () => Effect.exit(host.run(intent)),
      () =>
        Effect.promise(async () => {
          await rmdir(ledger);
          await rename(backup, ledger);
        }),
    );
    if (Exit.isSuccess(result)) throw new Error("Expected the settlement mutation to fail.");
    const outcome = failureOutcomeFromCause(result.cause);
    expect(Cause.hasInterrupts(result.cause)).toBe(interrupted);
    if (interrupted) expect(outcome.error).toBeInstanceOf(StateStoreError);
    else if (unknown) {
      if (!(outcome.error instanceof WorkspaceUncertainError))
        throw new Error("Expected uncertain evidence.");
      expect(outcome.error.reason).toBe("outcome-unknown");
      expect(outcome.error.context?.receipt).toEqual(outcome.workspaceReceipt);
    } else expect(outcome.error).toBe(operation);
    expect(outcome.additionalErrors).toEqual([
      ...(interrupted || unknown ? [] : [{ role: "cleanup" as const, error: cleanup }]),
      ...(!activation && !interrupted && !unknown && stage !== "observation"
        ? [{ role: "peer" as const, error: observation }]
        : []),
      ...(interrupted ? [] : [{ role: "cleanup" as const, error: expect.any(StateStoreError) }]),
    ]);
    const completed =
      activation || unknown
        ? ["worktree", "clear-staging"]
        : stage === "observation"
          ? ["worktree", "clear-staging", "activate"]
          : [];
    expect(outcome.workspaceReceipt).toMatchObject({
      requestId: intent.requestId,
      delivery: "unfinished",
      completed,
      next: [{ kind: "inspect" }],
    });
    attempted = false;
    expect(yield* host.target.status({ ...intent, origin: host.origin })).toMatchObject({
      workspace: { state: "creating", claim: { cpus: 2 } },
      pending: { delivery: "unfinished", completed },
    });
  }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["observation", "settlement"] as const)(
  "an admitted quiescent stop retains the receipt when storage fails during %s",
  (stage) =>
    Effect.gen(function* () {
      const storage = new StateStoreError({
        reason: "io",
        operation: "observe",
        remediation: "Inspect storage.",
      });
      let fault: Effect.Effect<void, StateStoreError> | undefined;
      const host = yield* fixture({
        observe: ({ state }) =>
          state === "stopping" && fault !== undefined
            ? fault.pipe(Effect.as({ runtime: "stopped", drained: true } as const))
            : undefined,
      });
      const create = host.create("one");
      yield* host.run(create);
      const { workspaceId, name, scope, machine } = create;
      const base = { workspaceId, name, scope, machine, method: "stop" } as const;
      yield* host.run({ ...base, requestId: "initial-stop", generation: 1 });
      const intent = { ...base, requestId: "verify-stop", generation: 2 };
      const ledger = join(host.root, "workspaces", "target.json");
      if (stage === "observation") fault = Effect.fail(storage);
      else
        fault = Effect.promise(async () => {
          await rename(ledger, `${ledger}.saved`);
          await mkdir(ledger);
        });
      const result = yield* Effect.exit(host.run(intent));
      if (stage === "settlement") {
        yield* Effect.promise(async () => {
          await rmdir(ledger);
          await rename(`${ledger}.saved`, ledger);
        });
      }
      if (Exit.isSuccess(result)) throw new Error("Expected admitted stop to report the storage failure.");
      const outcome = failureOutcomeFromCause(result.cause);
      if (stage === "observation") expect(outcome.error).toBe(storage);
      else expect(outcome.error).toBeInstanceOf(StateStoreError);
      expect(outcome.workspaceReceipt).toMatchObject({
        requestId: intent.requestId,
        delivery: "unfinished",
        completed: [],
        next: [{ kind: "inspect" }],
      });
      fault = undefined;
      expect(yield* host.target.status({ ...intent, origin: host.origin })).toMatchObject({
        workspace: { state: "stopping" },
        pending: { delivery: "unfinished", completed: [] },
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);
