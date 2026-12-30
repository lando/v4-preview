import { expect, test } from "bun:test";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { HostApprovalRequiredError, StateStoreError, WorkspaceUncertainError } from "@lando/sdk/errors";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

test.each(["inconclusive", "lost after reconcile", "stopped after reconcile"] as const)(
  "start requires running proof at admission: %s",
  (mode) =>
    Effect.runPromise(
      Effect.gen(function* () {
        let observing = false;
        let stopAfterObservation = false;
        const steps: string[] = [];
        const h = yield* fixture({
          observe: () => {
            if (!observing) return undefined;
            if (stopAfterObservation) {
              return Effect.sync(() => {
                stopAfterObservation = false;
                h.running.delete(workspaceId);
                return { runtime: "running" } as const;
              });
            }
            return mode === "stopped after reconcile" ? undefined : Effect.succeed({ runtime: "unknown" });
          },
          before: ({ entry }) =>
            Effect.sync(() => {
              if (observing) steps.push(entry.step);
            }),
        });
        const create = { ...h.create("one"), ttlMs: 10_000 };
        const { workspaceId, name, scope, machine } = create;
        yield* h.run(create);
        yield* TestClock.adjust("4 seconds");
        stopAfterObservation = mode !== "inconclusive";
        if (!stopAfterObservation) h.running.delete(workspaceId);
        observing = true;
        const start = {
          workspaceId,
          name,
          scope,
          machine,
          method: "start",
          generation: 1,
          requestId: "refresh-one",
          ttlMs: 20_000,
        } as const;

        const result = yield* Effect.result(h.run(start));

        const restarted = {
          completed: ["activate"],
          workspace: { state: "running", generation: 2, expiresAt: "1970-01-01T00:00:24.000Z" },
        };
        if (mode === "stopped after reconcile") {
          expect(result).toMatchObject({ _tag: "Success", success: restarted });
          expect(steps).toEqual(["activate"]);
          expect(h.running.has(workspaceId)).toBe(true);
          return;
        }
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            reason: "busy",
            context: { receipt: { delivery: "unknown", warnings: ["reconcile-failed"] } },
          },
        });
        expect(h.running.has(workspaceId)).toBe(false);
        expect(steps).toEqual([]);
        expect(yield* h.target.status({ ...start, origin: h.origin })).toMatchObject({
          workspace: { state: "running", fresh: false, generation: 1, expiresAt: "1970-01-01T00:00:10.000Z" },
          pending: { delivery: "unknown" },
        });
        observing = false;
        expect(yield* h.run(start)).toMatchObject(restarted);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);

test.each([
  [
    "storage",
    new StateStoreError({ operation: "observe", reason: "io", remediation: "Retry the storage read." }),
  ],
  [
    "explicit timeout",
    new WorkspaceUncertainError({
      reason: "timeout",
      message: "The runtime owner reported a timeout.",
      remediation: "Inspect runtime logs.",
    }),
  ],
  [
    "revoked approval",
    new HostApprovalRequiredError({
      appRoot: "/private/approval-app",
      message: "Approval changed during observation.",
      remediation: "Review changed commands.",
      items: [{ kind: "event-command", file: ".lando.yml", path: [], detail: ["changed command"] }],
    }),
  ],
] as const)("a post-approval %s observation failure does not refresh the workspace", (_, diagnostic) =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const { workspaceId, name, scope, machine } = h.create("one");
    const subject = { workspaceId, name, scope, machine };
    yield* h.run({ ...h.create("one"), ttlMs: 10_000 });
    yield* h.run(h.create("other"));
    yield* TestClock.adjust("4 seconds");
    let approved = false;
    let fail = true;
    const failed = Effect.fail(diagnostic);
    const unexpected = () => Effect.die("A running refresh performs no lifecycle steps.");
    const target = yield* makeWorkspaceTarget({
      lifecycle: {
        perform: unexpected,
        evidence: unexpected,
        resolveMaintenanceStop: unexpected,
        guardRemoval: unexpected,
        authorizeUse: unexpected,
        authorizeStart: () =>
          Effect.sync(() => {
            approved = true;
          }),
        observe: ({ id }) =>
          id === "other" || (approved && fail) ? failed : Effect.succeed({ runtime: "running" }),
      },
      sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
    }).pipe(Effect.provide(h.storeContext));
    const intent = {
      ...subject,
      generation: 1,
      method: "start",
      requestId: "refresh",
      ttlMs: 20_000,
    } as const;
    const dispatch = { origin: h.origin, intent, digest: intentDigest(intent) };

    const result = yield* Effect.exit(target.mutate(dispatch));

    if (Exit.isSuccess(result)) throw new Error("Expected the post-approval observation to fail.");
    const outcome = failureOutcomeFromCause(result.cause);
    expect(outcome.error).toBe(diagnostic);
    expect(outcome.workspaceReceipt).toMatchObject({
      requestId: intent.requestId,
      delivery: "unknown",
      warnings: ["reconcile-failed"],
      next: [{ kind: "inspect" }],
    });
    expect(yield* h.target.status({ ...intent, origin: h.origin })).toMatchObject({
      workspace: { state: "running", generation: 1, expiresAt: "1970-01-01T00:00:10.000Z" },
      pending: { delivery: "unknown" },
    });
    fail = false;
    expect(yield* target.mutate(dispatch)).toMatchObject({
      delivery: "settled",
      workspace: { generation: 2 },
    });
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer()), Effect.runPromise),
);

test.each(["initial", "after approval", "deadline"] as const)(
  "a stalled %s start observation is isolated",
  (phase) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const h = yield* fixture();
        const { workspaceId, name, scope, machine } = h.create("one");
        yield* h.run({ ...h.create("one"), ttlMs: 10_000 });
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let approved = false;
        const unexpected = () => Effect.die("A running refresh performs no lifecycle steps.");
        const target = yield* makeWorkspaceTarget({
          lifecycle: {
            perform: unexpected,
            evidence: unexpected,
            resolveMaintenanceStop: unexpected,
            guardRemoval: unexpected,
            authorizeUse: unexpected,
            authorizeStart: () =>
              Effect.sync(() => {
                approved = true;
              }),
            observe: () =>
              Effect.gen(function* () {
                if (phase === "initial" && !approved) {
                  yield* Deferred.succeed(entered, undefined);
                  yield* Effect.never;
                }
                if (phase !== "initial" && approved) {
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(release);
                }
                return { runtime: "running" } as const;
              }),
          },
          sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
        }).pipe(Effect.provide(h.storeContext));
        const intent = {
          workspaceId,
          name,
          scope,
          machine,
          generation: 1,
          method: "start",
          requestId: "refresh",
          ttlMs: 20_000,
        } as const;
        const start = yield* Effect.forkScoped(
          target.mutate({ origin: h.origin, intent, digest: intentDigest(intent) }),
        );
        yield* Deferred.await(entered);
        if (phase === "initial") {
          yield* TestClock.adjust("5 seconds");
        } else {
          const published = yield* TestClock.withLive(
            h.target
              .publishOffer({
                label: "unrelated",
                generation: "first",
                repository: h.repository,
                maxWorkspaces: 2,
                maxTransferBytes: 32 * 1024 ** 2,
                requireWorkspaceTrust: false,
                allow: [],
              })
              .pipe(Effect.timeout("1 second"), Effect.result),
          );
          expect(published).toMatchObject({ _tag: "Success", success: { state: "active" } });
          yield* phase === "deadline" ? TestClock.adjust("5 seconds") : Deferred.succeed(release, undefined);
        }
        const refreshed = yield* TestClock.withLive(
          Fiber.join(start).pipe(Effect.timeout("1 second"), Effect.result),
        );
        if (phase === "deadline") {
          expect(refreshed).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "WorkspaceAdmissionError", reason: "busy" },
          });
          expect(yield* h.target.status({ ...intent, origin: h.origin })).toMatchObject({
            workspace: { generation: 1, expiresAt: "1970-01-01T00:00:10.000Z" },
            pending: { delivery: "unknown" },
          });
          return;
        }
        expect(refreshed).toMatchObject({
          _tag: "Success",
          success: { delivery: "settled", workspace: { state: "running", generation: 2 } },
        });
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);
