import { expect, test } from "bun:test";
import { StateStoreError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import type { WorkspaceObservation } from "../../src/workspaces/capabilities.ts";
import { fixture } from "./target-fixture.ts";

const unobserved = (operation: string) =>
  new StateStoreError({ reason: "io", operation, remediation: "Retry." });

test.each(["unknown", "failed"] as const)(
  "an expiry probe reported as %s allows only the current authorized stop and holds its claim until drained",
  (probe) =>
    Effect.runPromise(
      Effect.gen(function* () {
        let observed: WorkspaceObservation | undefined;
        let stopCalls = 0;
        let probeFailed = false;
        const h = yield* fixture({
          observe: ({ id }) =>
            id !== "one"
              ? undefined
              : probeFailed
                ? Effect.fail(unobserved("observe"))
                : observed && Effect.succeed(observed),
          after: ({ entry, workspace }) =>
            Effect.sync(() => {
              if (workspace.id !== "one" || entry.step !== "stop") return;
              stopCalls += 1;
              probeFailed = false;
              observed = { runtime: "stopped", drained: false };
            }),
        });
        const { name, machine, scope, workspaceId } = h.create("one");
        const subject = { name, machine, scope, workspaceId };
        const selection = { origin: h.origin, scope, workspaceId };
        const stop = { ...subject, method: "stop", requestId: "stop-one", generation: 1 } as const;
        yield* h.run({ ...h.create("one"), ttlMs: 1000, cpus: 1 });
        yield* TestClock.adjust("1 second");
        if (probe === "failed") probeFailed = true;
        else observed = { runtime: "unknown" };
        const unrelated = yield* h.run({ ...h.create("other"), cpus: 1 });
        expect(unrelated.warnings).toEqual(["reconcile-failed"]);
        for (const method of ["start", "remove"] as const) {
          expect(
            yield* Effect.result(h.run({ ...subject, method, requestId: method, generation: 1 })),
          ).toMatchObject({ _tag: "Failure", failure: { reason: "busy" } });
        }
        expect(yield* Effect.result(h.run({ ...stop, requestId: "stale", generation: 0 }))).toMatchObject({
          _tag: "Failure",
          failure: { reason: "stale" },
        });
        expect(
          yield* Effect.result(h.run(stop, { origin: "ssh", installationId: scope.installationId })),
        ).toMatchObject({ _tag: "Failure", failure: { denial: "unknown-workspace" } });
        expect(stopCalls).toBe(0);

        expect(yield* Effect.result(h.run(stop))).toMatchObject({
          _tag: "Failure",
          failure: {
            reason: "outcome-unknown",
            context: {
              receipt: {
                requestId: "stop-one",
                delivery: "unfinished",
                warnings: ["reconcile-failed"],
                workspace: { state: "partial", generation: 2, claim: { cpus: 1 } },
              },
            },
          },
        });
        observed = { runtime: "stopped", drained: true };
        expect(yield* h.run(stop)).toMatchObject({
          delivery: "settled",
          workspace: { state: "stopped", generation: 2, expired: false },
        });
        expect((yield* h.target.status(selection)).workspace?.claim).toBeUndefined();
        expect(stopCalls).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);

test.each(["pending", "confirmed"] as const)(
  "an explicit stop cannot bypass a %s expiry token when the runtime is unknown",
  (phase) =>
    Effect.runPromise(
      Effect.gen(function* () {
        let stopCalls = 0;
        let unknown = false;
        const h = yield* fixture({
          ...(phase === "pending" ? { uncertainEvidenceFor: "stop" } : {}),
          observe: ({ id }) => (id === "one" && unknown ? Effect.succeed({ runtime: "unknown" }) : undefined),
          after: ({ entry, workspace }) =>
            Effect.gen(function* () {
              if (workspace.id !== "one" || entry.step !== "stop") return;
              stopCalls += 1;
              unknown = true;
              if (phase === "pending") return yield* unobserved("stop");
            }),
        });
        const { name, machine, scope, workspaceId } = h.create("one");
        const selection = { origin: h.origin, scope, workspaceId };
        yield* h.run({ ...h.create("one"), ttlMs: 1000, cpus: 1 });
        yield* TestClock.adjust("1 second");
        expect((yield* h.run({ ...h.create("other"), cpus: 1 })).warnings).toEqual(["reconcile-failed"]);
        const stop = {
          method: "stop",
          requestId: "stop-one",
          generation: 1,
          name,
          machine,
          scope,
          workspaceId,
        } as const;

        expect(yield* Effect.result(h.run(stop))).toMatchObject({
          _tag: "Failure",
          failure: { reason: "busy", context: { receipt: { delivery: "unknown" } } },
        });
        expect((yield* h.target.status(selection)).workspace).toMatchObject({
          generation: 1,
          expired: true,
          claim: { cpus: 1 },
        });
        expect(stopCalls).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
);

test("an explicit stop settles without dispatching an owner stop after reconciling an out-of-band stop", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let stopCalls = 0;
      const h = yield* fixture({
        after: ({ entry, workspace }) =>
          Effect.sync(() => {
            if (workspace.id === "one" && entry.step === "stop") stopCalls += 1;
          }),
      });
      const create = h.create("one");
      const { name, machine, scope, workspaceId } = create;
      yield* h.run(create);
      h.running.delete(workspaceId);

      const stopped = yield* h.run({
        method: "stop",
        requestId: "stop-after-oob",
        generation: 1,
        name,
        machine,
        scope,
        workspaceId,
      });

      expect(stopped).toMatchObject({
        requestId: "stop-after-oob",
        delivery: "settled",
        workspace: { state: "stopped", generation: 2 },
      });
      expect(stopped.workspace?.claim).toBeUndefined();
      expect(stopCalls).toBe(0);
    }).pipe(Effect.scoped),
  ));
