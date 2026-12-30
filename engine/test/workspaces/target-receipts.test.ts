import { expect, test } from "bun:test";
import { StateStoreError, WorkspaceNotStartedError, WorkspaceRemoveRefusedError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber } from "effect";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { fixture } from "./target-fixture.ts";

const check = <E>(body: Effect.Effect<void, E, import("effect").Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(body));

const offered = (h: Effect.Success<ReturnType<typeof fixture>>, maxWorkspaces = 2) =>
  Effect.gen(function* () {
    const offer = { label: "test-offer", generation: "first" };
    yield* h.target.publishOffer({
      ...offer,
      repository: h.repository,
      maxWorkspaces,
      maxTransferBytes: 32 * 1024 ** 2,
      requireWorkspaceTrust: false,
      allow: [],
    });
    const scope = { installationId: "client-1", projectId: "clone-1", offer };
    const origin = { origin: "ssh", installationId: scope.installationId } as const;
    const intent = { ...h.create("one"), scope };
    return { offer, origin, intent, selection: { origin, scope, workspaceId: intent.workspaceId } };
  });

test("first revocation denials can be recovered after reply loss without exposing workspace details", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture();
      const { offer, origin, intent: one } = yield* offered(h, 1);
      yield* h.run(one, origin);
      expect(yield* Effect.flip(h.run({ ...h.create("two"), scope: one.scope }, origin))).toMatchObject({
        _tag: "WorkspaceAdmissionError",
        reason: "quota",
      });
      yield* h.target.revokeOffer(offer.label);
      const create = { ...h.create("three"), scope: one.scope };
      const { workspaceId, name, scope, machine } = one;
      const start = {
        workspaceId,
        name,
        scope,
        machine,
        method: "start",
        requestId: "start-one",
        generation: 1,
      } as const;
      for (const intent of [create, start]) {
        const { requestId, workspaceId, method, machine, scope } = intent;
        const refusal = yield* Effect.flip(h.run(intent, origin));
        const status = yield* h.target.status({ origin, scope, workspaceId, requestId, method });
        expect(status.pending).toMatchObject({ requestId, method, delivery: "settled", outcome: "denied" });
        const replay = yield* Effect.flip(h.run(intent, origin));
        const identity = { requestId, workspaceId, method, machine };
        for (const answer of [refusal, replay]) {
          expect(answer).toMatchObject({ _tag: "WorkspaceMachineError", denial: "revoked" });
          if (answer._tag !== "WorkspaceMachineError") return yield* answer;
          expect(answer.context?.receipt).toEqual({ ...identity, delivery: "settled", next: [] });
        }
      }
      const changed = yield* Effect.flip(h.run({ ...create, commit: "b".repeat(40) }, origin));
      expect(changed).toMatchObject({ _tag: "WorkspaceRequestError", reason: "intent-changed" });
    }),
  ));

test("a revoked offer denies the retry without settling the recorded create", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture({
        after: ({ entry }) =>
          entry.step === "activate"
            ? Effect.fail(
                new StateStoreError({ reason: "io", operation: "mutate", remediation: "Retry later." }),
              )
            : Effect.void,
      });
      const { offer, origin, intent, selection } = yield* offered(h);
      expect(yield* Effect.flip(h.run(intent, origin))).toMatchObject({ _tag: "StateStoreError" });
      yield* h.target.revokeOffer(offer.label);

      const refusal = yield* Effect.flip(h.run(intent, origin));
      const status = yield* h.target.status({ ...selection, requestId: intent.requestId });
      expect(refusal).toMatchObject({
        _tag: "WorkspaceMachineError",
        denial: "revoked",
        context: {
          receipt: {
            delivery: "unfinished",
            requestId: intent.requestId,
            completed: ["checkout"],
          },
        },
      });
      expect(status.pending).toMatchObject({
        delivery: "unfinished",
        completed: ["checkout"],
      });
    }),
  ));

test("revocation during activation preserves the in-flight receipt without suggesting a competing stop", () =>
  check(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* fixture({
        after: ({ entry }) =>
          entry.step === "activate"
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
      });
      const { offer, origin, intent, selection } = yield* offered(h);
      const first = yield* Effect.forkScoped(h.run(intent, origin));
      yield* Deferred.await(entered);
      yield* h.target.revokeOffer(offer.label);

      const refusal = yield* Effect.flip(h.run(intent, origin));
      const status = yield* h.target.status(selection);
      expect(refusal).toMatchObject({
        _tag: "WorkspaceMachineError",
        denial: "revoked",
        context: { receipt: { delivery: "unfinished" } },
      });
      if (refusal._tag !== "WorkspaceMachineError") return yield* refusal;
      expect(refusal.context?.receipt.next.some(({ id }) => id === "apps:workspace:stop")).toBe(false);
      expect(status.next.some(({ id }) => id === "apps:workspace:stop")).toBe(false);
      yield* Deferred.succeed(release, undefined);
      const settled = yield* Fiber.join(first);
      expect(yield* h.run(intent, origin)).toEqual(settled);
    }),
  ));

test("a foreign project using the same request ID gets no checkpoint details", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture({
        after: ({ entry }) => (entry.step === "activate" ? activationFailure : Effect.void),
      });
      const { origin, intent } = yield* offered(h);
      expect(yield* Effect.flip(h.run(intent, origin))).toMatchObject({ reason: "start-failed" });

      const refusal = yield* Effect.flip(
        h.run({ ...intent, scope: { ...intent.scope, projectId: "other-clone" } }, origin),
      );
      expect(refusal).toMatchObject({
        _tag: "WorkspaceMachineError",
        denial: "unknown-workspace",
        context: { receipt: { delivery: "settled", next: [] } },
      });
      if (refusal._tag !== "WorkspaceMachineError") return yield* refusal;
      expect(refusal.context?.receipt.workspace).toBeUndefined();
      expect(refusal.context?.receipt.completed).toBeUndefined();
    }),
  ));

test("a refusal honors a request ID another workspace recorded while the guard was running", () =>
  check(
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const h = yield* fixture({
        guards: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(
              Effect.fail(
                new WorkspaceRemoveRefusedError({
                  reason: "dirty",
                  message: "The workspace has uncommitted changes.",
                  remediation: "Preserve changes.",
                }),
              ),
            ),
          ),
      });
      yield* h.target.setBudget({ cpus: 4, memoryBytes: 16 * 1024 ** 3 });
      const one = h.create("one");
      yield* h.run(one);
      const operation = {
        workspaceId: one.workspaceId,
        name: one.name,
        scope: one.scope,
        machine: one.machine,
      };
      yield* h.run({ ...operation, method: "stop", requestId: "stop-one", generation: 1 });
      const remove = {
        ...operation,
        method: "remove",
        requestId: "reused-id",
        generation: 2,
      } as const;
      const losingRefusal = yield* Effect.forkScoped(Effect.flip(h.run(remove)));
      yield* Deferred.await(entered);
      const overBudget = { ...h.create("two"), requestId: remove.requestId, cpus: 8 };
      const recorded = yield* Effect.flip(h.run(overBudget));
      expect(recorded).toMatchObject({ _tag: "WorkspaceAdmissionError", reason: "over-budget" });

      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(losingRefusal)).toMatchObject({
        _tag: "WorkspaceRequestError",
        reason: "intent-changed",
      });
      expect(yield* Effect.flip(h.run(overBudget))).toEqual(recorded);
    }),
  ));

const activationFailure = Effect.fail(
  new WorkspaceNotStartedError({
    reason: "start-failed",
    message: "Activation failed.",
    remediation: "Inspect startup diagnostics.",
  }),
);

for (const method of ["create", "start"] as const) {
  test(`partial ${method} with a held claim offers a superseding start and stop before resuming`, () =>
    check(
      Effect.gen(function* () {
        const h = yield* fixture({
          after: ({ entry, intent }) =>
            entry.step === "activate" && intent.method === method ? activationFailure : Effect.void,
        });
        const create = h.create("one");
        const { name, workspaceId, scope, machine } = create;
        const operation = { name, workspaceId, scope, machine };
        const intent: WorkspaceIntent =
          method === "create" ? create : { ...operation, method, requestId: "start-one", generation: 2 };
        if (method === "start") {
          yield* h.run(create);
          yield* h.run({ ...operation, method: "stop", requestId: "stop-before-start", generation: 1 });
        }

        const failure = yield* Effect.flip(h.run(intent));
        const { requestId } = intent;
        const status = yield* h.target.status({ origin: h.origin, scope, workspaceId, requestId });
        if (failure._tag !== "WorkspaceNotStartedError") return yield* failure;
        expect(failure.context?.receipt).toMatchObject({
          delivery: "unfinished",
          workspace: { state: "partial", claim: { cpus: 2 } },
        });
        const byWorkspace = { args: { workspace: workspaceId }, flags: {}, on: "client" } as const;
        const byRequest = { args: {}, flags: { request: requestId }, on: "client" } as const;
        const choices = [
          { ...byWorkspace, kind: "supersede", id: "apps:workspace:start", reason: "finish-partial" },
          { ...byWorkspace, kind: "supersede", id: "apps:workspace:stop", reason: "release-held-claim" },
          { ...byWorkspace, kind: "inspect", id: "apps:workspace:status", reason: "learn-outcome" },
          { ...byRequest, kind: "resume", id: `apps:workspace:${method}`, reason: "resume-same-machine" },
        ] as const;
        expect(failure.context?.receipt.next).toEqual(choices);
        expect(status.next).toEqual(choices);

        const generation = intent.generation + 1;
        yield* h.run({ ...operation, method: "stop", requestId: "stop-partial", generation });
        const retry = yield* Effect.flip(h.run(intent));
        expect(retry).toMatchObject({ _tag: "WorkspaceRequestError", reason: "stale" });
      }),
    ));
}

test("a request whose digest does not match its content fails without a receipt", () =>
  check(
    Effect.gen(function* () {
      const h = yield* fixture();
      const failure = yield* Effect.flip(
        h.target.mutate({ origin: h.origin, intent: h.create("one"), digest: "0".repeat(64) }),
      );
      expect(failure).toMatchObject({ _tag: "WorkspaceRequestError", reason: "intent-changed" });
      expect(failure).not.toHaveProperty("context");
    }),
  ));
