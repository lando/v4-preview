import { expect, test } from "bun:test";
import { failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import {
  ProviderInternalError,
  ProviderUnavailableError,
  StateStoreError,
  WorkspaceNotStartedError,
  WorkspaceUnavailableError,
} from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";
import { receiptFromOwnerCause } from "../../src/workspaces/owner-failure.ts";
import { fixture } from "./target-fixture.ts";

const providerOffline = new ProviderUnavailableError({
  providerId: "test",
  operation: "observe",
  message: "The runtime went offline.",
  remediation: "Restore the runtime before resuming.",
});
const cleanup = new ProviderInternalError({
  providerId: "test",
  operation: "close-observer",
  message: "The runtime connection did not close cleanly.",
  remediation: "Check the runtime connection.",
});

test.each([
  "worktree step",
  "activation step",
  "final observation",
  "final observation after a step failure",
  "final observation after interruption",
] as const)("a cleanup storage failure during the %s leaves activation unsettled", (when) =>
  Effect.gen(function* () {
    const refused = new WorkspaceNotStartedError({
      reason: "approval-required",
      message: "The observation owner could not confirm approval.",
      remediation: "Check workspace approval.",
    });
    const store = new StateStoreError({
      operation: when === "worktree step" ? "worktree" : when === "activation step" ? "activate" : "observe",
      reason: "io",
      remediation: "Check workspace storage.",
    });
    const storageCause = mergeFailure(Cause.fail(refused), Cause.fail(store), "cleanup");
    let attempted = false;
    const host = yield* fixture({
      before: ({ entry }) =>
        Effect.gen(function* () {
          if (when === "activation step" && entry.step === "activate")
            return yield* Effect.failCause(
              mergeFailure(Cause.fail(providerOffline), Cause.fail(store), "cleanup"),
            );
          if (entry.step !== "worktree" || when === "final observation") return;
          if (when === "activation step") return;
          attempted = true;
          if (when === "worktree step") return yield* Effect.failCause(storageCause);
          if (when === "final observation after interruption")
            return yield* Effect.failCause(Cause.interrupt(7));
          return yield* providerOffline;
        }),
      after: ({ entry }) =>
        Effect.sync(() => {
          if (entry.step === "activate") attempted = true;
        }),
      observe: () => (attempted && when !== "worktree step" ? Effect.failCause(storageCause) : undefined),
    });
    const intent = host.create("one");
    const result = yield* Effect.exit(host.run(intent));
    if (Exit.isSuccess(result)) throw new Error("Expected workspace work to fail.");
    const outcome = failureOutcomeFromCause(result.cause);
    const priorFailure = when === "final observation after a step failure";
    expect(Cause.hasInterrupts(result.cause)).toBe(when === "final observation after interruption");
    expect(outcome.error).toBe(priorFailure || when === "activation step" ? providerOffline : refused);
    const storageFailure = { role: "cleanup", error: store } as const;
    expect(outcome.additionalErrors).toEqual(
      priorFailure ? [{ role: "peer", error: refused }, storageFailure] : [storageFailure],
    );
    const completed =
      when === "final observation"
        ? ["worktree", "clear-staging", "activate"]
        : when === "activation step"
          ? ["worktree", "clear-staging"]
          : [];
    expect(outcome.workspaceReceipt).toMatchObject({
      requestId: intent.requestId,
      delivery: "unfinished",
      completed,
      next: [{ kind: "inspect" }],
    });
    expect(yield* host.target.status({ ...intent, origin: host.origin })).toMatchObject({
      workspace: { state: "creating", claim: { cpus: 2 } },
      pending: { delivery: "unfinished", completed },
    });
  }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["defect", "typed and defect"] as const)(
  "a final observation with a %s keeps the completed activation and its receipt",
  (mode) =>
    Effect.gen(function* () {
      const defect = new Error("The runtime observation crashed.");
      const refused = new WorkspaceNotStartedError({
        reason: "approval-required",
        message: "The observation owner could not confirm approval.",
        remediation: "Check workspace approval.",
      });
      const cause =
        mode === "defect"
          ? Cause.die(defect)
          : mergeFailure(Cause.fail(refused), Cause.die(defect), "cleanup");
      let activated = false;
      const host = yield* fixture({
        after: ({ entry }) =>
          Effect.sync(() => {
            if (entry.step === "activate") activated = true;
          }),
        observe: () => (activated ? Effect.failCause(cause) : undefined),
      });

      const result = yield* Effect.exit(host.run(host.create("one")));
      if (Exit.isSuccess(result)) throw new Error("Expected the final observation to fail.");
      const outcome = failureOutcomeFromCause(result.cause);
      expect(outcome.error).toBe(mode === "defect" ? defect : refused);
      expect(outcome.additionalErrors).toEqual(mode === "defect" ? [] : [{ role: "cleanup", error: defect }]);
      expect(receiptFromOwnerCause(result.cause)).toMatchObject({
        delivery: "unfinished",
        completed: ["worktree", "clear-staging", "activate"],
        workspace: { state: "partial", claim: { cpus: 2 } },
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["worktree", "activate"] as const)(
  "a failed %s keeps the step primary and adds failure of the final observation",
  (step) =>
    Effect.gen(function* () {
      const failure = new ProviderInternalError({
        providerId: "test",
        operation: step,
        message: "The step failed.",
        remediation: "Check the runtime before resuming.",
      });
      const rollback = new ProviderInternalError({
        providerId: "test",
        operation: "rollback",
        message: "Reverting the step also failed.",
        remediation: "Check the step's rollback before resuming.",
      });
      let attempted = false;
      const host = yield* fixture({
        before: ({ entry }) =>
          Effect.gen(function* () {
            if (entry.step !== step) return;
            attempted = true;
            return yield* Effect.failCause(
              mergeFailure(Cause.fail(failure), Cause.fail(rollback), "rollback"),
            );
          }),
        observe: () =>
          attempted
            ? Effect.failCause(mergeFailure(Cause.fail(providerOffline), Cause.fail(cleanup), "cleanup"))
            : undefined,
      });

      const result = yield* Effect.exit(host.run(host.create("one")));
      if (Exit.isSuccess(result)) throw new Error("Expected the workspace step to fail.");
      const outcome = failureOutcomeFromCause(result.cause);
      expect(outcome.error).toBe(failure);
      expect(outcome.additionalErrors).toEqual([
        { role: "rollback", error: rollback },
        { role: "peer", error: providerOffline },
        { role: "cleanup", error: cleanup },
      ]);
      expect(receiptFromOwnerCause(result.cause)).toMatchObject({
        delivery: "unfinished",
        completed: step === "worktree" ? [] : ["worktree", "clear-staging"],
        workspace: { state: "partial", claim: { cpus: 2 } },
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["defect", "interruption"] as const)(
  "a worktree %s with typed cleanup is not replaced by workspace uncertainty",
  (mode) =>
    Effect.gen(function* () {
      const defect = new Error("The worktree owner crashed.");
      const cleanup = new WorkspaceUnavailableError({
        reason: "prerequisite-missing",
        message: "The worktree owner lost access during cleanup.",
        remediation: "Restore worktree access.",
      });
      const cause = mergeFailure(
        mode === "defect" ? Cause.die(defect) : Cause.interrupt(7),
        Cause.fail(cleanup),
        "cleanup",
      );
      const host = yield* fixture({
        before: ({ entry }) => (entry.step === "worktree" ? Effect.failCause(cause) : Effect.void),
      });

      const result = yield* Effect.exit(host.run(host.create("one")));
      if (Exit.isSuccess(result)) throw new Error("Expected the worktree step to fail.");
      const outcome = failureOutcomeFromCause(result.cause);
      if (mode === "defect") {
        expect(outcome.error).toBe(defect);
        expect(outcome.additionalErrors).toEqual([{ role: "cleanup", error: cleanup }]);
      } else {
        expect(Cause.hasInterrupts(result.cause)).toBe(true);
        expect(outcome.error).toBe(cleanup);
      }
      expect(receiptFromOwnerCause(result.cause)).toMatchObject({
        delivery: "unfinished",
        completed: [],
        workspace: { state: "partial" },
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["worktree", "activate"] as const)(
  "a pure %s interruption stays an interruption when the final observation fails",
  (step) =>
    Effect.gen(function* () {
      let attempted = false;
      const host = yield* fixture({
        before: ({ entry }) =>
          Effect.gen(function* () {
            if (entry.step !== step) return;
            attempted = true;
            return yield* Effect.interrupt;
          }),
        observe: () => (attempted ? Effect.fail(providerOffline) : undefined),
      });
      const intent = host.create("one");
      const result = yield* Effect.exit(host.run(intent));
      if (Exit.isSuccess(result)) throw new Error("Expected workspace work to be interrupted.");
      expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
      const status = yield* host.target.status({ ...intent, origin: host.origin });
      expect(status.pending).toMatchObject({
        delivery: "unfinished",
        completed: step === "worktree" ? [] : ["worktree", "clear-staging"],
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);
