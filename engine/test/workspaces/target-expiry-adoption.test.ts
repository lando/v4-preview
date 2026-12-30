import { expect, test } from "bun:test";
import { StateStoreError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { fixture } from "./target-fixture.ts";

const resources = { cpus: 1, memoryBytes: 1024 ** 3 };

test("adopting a stopped TTL workspace starts one new deadline without advancing the user fence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const h = yield* fixture();
      const create = h.create("one");
      const { name, machine, scope, workspaceId } = create;
      const selection = { origin: h.origin, scope, workspaceId };
      yield* h.run({ ...create, ...resources, ttlMs: 1000 });
      yield* h.run({
        method: "stop",
        requestId: "stop-one",
        generation: 1,
        name,
        machine,
        scope,
        workspaceId,
      });
      yield* TestClock.adjust("4 seconds");
      h.running.add(workspaceId);

      yield* h.run({ ...h.create("adopt"), ...resources });
      const afterAdoption = yield* h.target.status(selection);
      expect(afterAdoption.workspace).toMatchObject({
        state: "running",
        generation: 2,
        expiresAt: "1970-01-01T00:00:05.000Z",
        claim: resources,
      });
      yield* TestClock.adjust("500 millis");
      yield* h.run({ ...h.create("observe"), ...resources });
      expect((yield* h.target.status(selection)).workspace?.expiresAt).toBe("1970-01-01T00:00:05.000Z");

      yield* TestClock.adjust("500 millis");
      yield* h.run({ ...h.create("expire"), ...resources });
      expect(h.running.has(workspaceId)).toBe(false);
      const settled = (yield* h.target.status(selection)).workspace;
      expect(settled).toMatchObject({ state: "stopped", generation: 2, expired: false });
      expect(settled?.claim).toBeUndefined();
      expect(settled?.expiresAt).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("a restarted removal checkpoint adopts the claim without inventing a TTL stop", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const h = yield* fixture({
        before: ({ entry }) =>
          entry.step === "destroy"
            ? Effect.fail(new StateStoreError({ reason: "io", operation: "destroy", remediation: "Retry." }))
            : Effect.void,
      });
      const create = h.create("one");
      const { name, machine, scope, workspaceId } = create;
      const subject = { name, machine, scope, workspaceId };
      const remove = { ...subject, method: "remove", requestId: "remove-one", generation: 2 } as const;
      yield* h.run({ ...create, ...resources, ttlMs: 1000 });
      yield* h.run({ ...subject, method: "stop", requestId: "stop-one", generation: 1 });
      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", operation: "destroy" },
      });
      h.running.add(workspaceId);
      yield* h.run({ ...h.create("adopt"), ...resources });
      yield* TestClock.adjust("2 seconds");
      yield* h.run({ ...h.create("later"), ...resources });

      const status = yield* h.target.status({
        origin: h.origin,
        scope,
        workspaceId,
        method: "remove",
        requestId: remove.requestId,
      });
      expect(status.workspace).toMatchObject({
        state: "partial",
        generation: 3,
        expired: false,
        claim: resources,
      });
      expect(status.workspace?.expiresAt).toBeUndefined();
      expect(status.pending).toMatchObject({ delivery: "unfinished", completed: [] });
      expect(h.running.has(workspaceId)).toBe(true);
      expect(
        yield* Effect.result(h.run({ ...subject, method: "stop", requestId: "fresh-stop", generation: 3 })),
      ).toMatchObject({ _tag: "Failure", failure: { reason: "invalid-state" } });
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));
