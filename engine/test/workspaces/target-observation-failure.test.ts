import { expect, test } from "bun:test";
import { annotateWorkspaceReceipt, failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import { StateStoreError, WorkspaceRemoveRefusedError, WorkspaceUncertainError } from "@lando/sdk/errors";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { Cause, Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import type { WorkspaceLifecycleCapability } from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

test.each(["own typed receipt", "sibling SDK annotation", "post-stop typed receipt"] as const)(
  "resumed removal rejects a false settled receipt from %s",
  (source) =>
    Effect.gen(function* () {
      const interrupted = new StateStoreError({ operation: "prune", reason: "io", remediation: "Retry." });
      const cleanup = new Error("Closing the observation failed.");
      const sibling = source === "sibling SDK annotation";
      const postStop = source === "post-stop typed receipt";
      let dispatchStop = false;
      let stopCompleted = false;
      let failObservation: WorkspaceLifecycleCapability["observe"] | undefined;
      const host = yield* fixture({
        before: ({ entry }) => (entry.step === "prune" ? Effect.fail(interrupted) : Effect.void),
        after: ({ entry }) =>
          Effect.sync(() => {
            if (dispatchStop && entry.step === "stop") stopCompleted = true;
          }),
        observe: (workspace) => (postStop && !stopCompleted ? undefined : failObservation?.(workspace)),
      });
      const create = host.create("one");
      const { workspaceId, name, scope, machine } = create;
      const subject = { workspaceId, name, scope, machine };
      const intent = { ...subject, requestId: "remove-one", method: "remove", generation: 2 } as const;
      yield* host.run(create);
      yield* host.run({ ...subject, requestId: "stop-one", method: "stop", generation: 1 });
      expect(yield* Effect.flip(host.run(intent))).toBe(interrupted);
      if (sibling) yield* host.run(host.create("other"));
      const forged: WorkspaceReceipt = {
        workspaceId,
        requestId: intent.requestId,
        method: "remove",
        machine,
        delivery: "settled",
        completed: ["destroy", "prune"],
        next: [],
      };
      const diagnostic = new WorkspaceRemoveRefusedError({
        reason: "changed",
        message: "Observation could not prove the checkout identity.",
        remediation: "Review the checkout.",
        ...(sibling ? {} : { context: { receipt: forged } }),
      });
      const failed = mergeFailure(Cause.fail(diagnostic), Cause.die(cleanup), "cleanup");
      const failure = sibling ? mergeFailure(failed, Cause.interrupt(7), "peer") : failed;
      const cause = sibling ? annotateWorkspaceReceipt(failure, forged) : failure;
      const failedWorkspace = sibling ? "other" : workspaceId;
      if (postStop) host.running.add(workspaceId);
      dispatchStop = postStop;
      failObservation = (workspace) =>
        workspace.id === failedWorkspace ? Effect.failCause(cause) : Effect.succeed({ runtime: "unknown" });

      const result = yield* Effect.exit(
        host.target.mutate({ origin: host.origin, intent, digest: intentDigest(intent), resume: true }),
      );

      if (Exit.isSuccess(result)) throw new Error("Expected the observation failure.");
      expect(Cause.hasInterrupts(result.cause)).toBe(sibling);
      expect(stopCompleted).toBe(postStop);
      const outcome = failureOutcomeFromCause(result.cause);
      expect(outcome.error).toMatchObject({
        _tag: diagnostic._tag,
        reason: diagnostic.reason,
        message: diagnostic.message,
      });
      expect(outcome.additionalErrors).toEqual([{ role: "cleanup", error: cleanup }]);
      expect(outcome.workspaceReceipt).toMatchObject({
        requestId: intent.requestId,
        delivery: "unfinished",
        completed: ["destroy"],
        next: [{ kind: "inspect" }],
      });
      if (!sibling) {
        expect(outcome.error).toMatchObject({ context: { receipt: outcome.workspaceReceipt } });
      }
      failObservation = undefined;
      expect(yield* host.target.status({ ...intent, origin: host.origin })).toMatchObject({
        pending: { delivery: "unfinished", completed: ["destroy"] },
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("an expiry observation before start approval cannot report a new request as settled", () =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const { workspaceId, name, scope, machine } = h.create("one");
    yield* h.run({ ...h.create("one"), ttlMs: 1000 });
    const intent = {
      workspaceId,
      name,
      scope,
      machine,
      method: "start",
      generation: 1,
      requestId: "refresh",
    } as const;
    const diagnostic = new WorkspaceUncertainError({
      reason: "timeout",
      message: "The owner could not observe the expiring app.",
      remediation: "Inspect the runtime.",
    });
    const cleanup = new Error("Releasing the runtime observer failed.");
    const failed = mergeFailure(Cause.fail(diagnostic), Cause.die(cleanup), "cleanup");
    const forged: WorkspaceReceipt = { ...intent, delivery: "settled", completed: ["activate"], next: [] };
    let expired = false;
    const unexpected = () => Effect.die("Unobserved expiry permits neither maintenance nor approval.");
    const target = yield* makeWorkspaceTarget({
      lifecycle: {
        perform: unexpected,
        evidence: unexpected,
        resolveMaintenanceStop: unexpected,
        guardRemoval: unexpected,
        authorizeUse: unexpected,
        authorizeStart: unexpected,
        observe: () =>
          expired
            ? Effect.failCause(annotateWorkspaceReceipt(failed, forged))
            : Effect.succeed({ runtime: "running" }),
      },
      sampleHeadroom: TestClock.adjust("1 second").pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            expired = true;
          }),
        ),
        Effect.as({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
      ),
    }).pipe(Effect.provide(h.storeContext));

    const result = yield* Effect.exit(
      target.mutate({ origin: h.origin, intent, digest: intentDigest(intent) }),
    );

    if (Exit.isSuccess(result)) throw new Error("Expected the expiry observation failure.");
    const outcome = failureOutcomeFromCause(result.cause);
    expect(outcome.error).toBe(diagnostic);
    expect(outcome.additionalErrors).toEqual([{ role: "cleanup", error: cleanup }]);
    expect(outcome.workspaceReceipt).toMatchObject({
      requestId: intent.requestId,
      delivery: "unknown",
      next: [{ kind: "inspect" }],
    });
    expect(outcome.workspaceReceipt?.completed).toBeUndefined();
    expect(yield* h.target.status({ ...intent, origin: h.origin })).toMatchObject({
      workspace: { state: "running", generation: 1, expired: true },
      pending: { delivery: "unknown" },
    });
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise));

test("start runs approval and the runtime check on the original class adapter", () =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const { workspaceId, name, scope, machine } = h.create("one");
    yield* h.run(h.create("one"));
    const unexpected = () => Effect.die("A refresh does not dispatch any lifecycle steps.");
    class Lifecycle implements WorkspaceLifecycleCapability {
      #approved = false;
      readonly perform = unexpected;
      readonly evidence = unexpected;
      readonly resolveMaintenanceStop = unexpected;
      readonly guardRemoval = unexpected;
      readonly authorizeUse = unexpected;

      authorizeStart() {
        return Effect.sync(() => {
          this.#approved = true;
        });
      }

      observe() {
        return Effect.sync(() =>
          this.#approved ? ({ runtime: "running" } as const) : ({ runtime: "unknown" } as const),
        );
      }
    }
    const target = yield* makeWorkspaceTarget({
      lifecycle: new Lifecycle(),
      sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
    }).pipe(Effect.provide(h.storeContext));
    const intent = {
      workspaceId,
      name,
      scope,
      machine,
      requestId: "refresh",
      method: "start",
      generation: 1,
    } as const;

    const result = yield* target.mutate({ origin: h.origin, intent, digest: intentDigest(intent) });

    expect(result).toMatchObject({ delivery: "settled", workspace: { state: "running", generation: 2 } });
  }).pipe(Effect.scoped, Effect.runPromise));
