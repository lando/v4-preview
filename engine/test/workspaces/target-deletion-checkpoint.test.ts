import { expect, test } from "bun:test";
import {
  WorkspaceMachineError,
  WorkspaceRemoveRefusedError,
  WorkspaceUnavailableError,
} from "@lando/sdk/errors";
import { Deferred, Effect, Fiber, type Scope } from "effect";
import type { WorkspaceOrigin } from "../../src/workspaces/capabilities.ts";
import { fixture } from "./target-fixture.ts";

const check = <E>(body: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(body));
const changed = () =>
  new WorkspaceRemoveRefusedError({
    reason: "changed",
    message: "The inspection changed.",
    remediation: "Preserve the checkout.",
  });

test.each(["prune refused", "destroy uncertain", "stop in between", "native with revoked offer"] as const)(
  "%s cannot replace an unfinished removal journal",
  (scenario) =>
    check(
      Effect.gen(function* () {
        const guarding = yield* Deferred.make<void>();
        const releaseGuard = yield* Deferred.make<void>();
        let fail = true;
        let destroys = 0;
        let inspectionDigest = "b".repeat(64);
        let holdGuard = false;
        let guardRefusal: WorkspaceMachineError | WorkspaceUnavailableError | undefined;
        const unknownDestroy = scenario === "destroy uncertain";
        const hostTakeover = scenario === "native with revoked offer";
        const h = yield* fixture({
          ...(unknownDestroy ? { uncertainEvidenceFor: "destroy" } : {}),
          guards: () =>
            Effect.gen(function* () {
              if (guardRefusal !== undefined) return yield* guardRefusal;
              if (holdGuard) {
                yield* Deferred.succeed(guarding, undefined);
                yield* Deferred.await(releaseGuard);
              }
              return { _tag: "Inspected", inspectionDigest };
            }),
          before: ({ entry }) =>
            fail && !unknownDestroy && entry.step === "prune" ? Effect.fail(changed()) : Effect.void,
          after: ({ entry }) =>
            Effect.gen(function* () {
              if (entry.step !== "destroy") return;
              destroys += 1;
              if (fail && unknownDestroy) return yield* changed();
            }),
        });
        const offer = { label: "builder", generation: "first" };
        if (hostTakeover) {
          yield* h.target.publishOffer({
            ...offer,
            repository: h.repository,
            maxWorkspaces: 1,
            maxTransferBytes: 1024,
            requireWorkspaceTrust: false,
            allow: [],
          });
        }
        const scope = hostTakeover ? { installationId: "remote", projectId: "clone", offer } : h.scope;
        const remote: WorkspaceOrigin = { origin: "ssh", installationId: scope.installationId };
        const origin = hostTakeover ? remote : h.origin;
        const create = { ...h.create("one"), scope };
        const { workspaceId, name, machine } = create;
        const base = { workspaceId, name, machine, scope };
        yield* h.run(create, origin);
        yield* h.run({ ...base, method: "stop", generation: 1, requestId: "initial-stop" }, origin);
        const remove = { ...base, method: "remove", generation: 2, requestId: "original-remove" } as const;
        expect(yield* Effect.result(h.run(remove, origin))).toMatchObject({
          _tag: "Failure",
          failure: {
            reason: "changed",
            context: { receipt: { delivery: "unfinished", completed: unknownDestroy ? [] : ["destroy"] } },
          },
        });
        if (hostTakeover) yield* h.target.revokeOffer(offer.label);
        fail = false;
        const competing = {
          ...base,
          scope: hostTakeover ? h.scope : scope,
          method: scenario === "stop in between" ? "stop" : "remove",
          generation: 3,
          requestId: "new-request",
        } as const;

        const refused = yield* Effect.result(h.run(competing));

        expect(refused).toMatchObject({ _tag: "Failure", failure: { reason: "invalid-state" } });
        if (!hostTakeover && refused._tag === "Failure")
          expect(refused.failure.remediation).toContain("lando workspace:status one");
        expect(destroys).toBe(1);
        expect(h.checkouts.has(workspaceId)).toBe(true);
        expect(yield* h.target.status({ ...base, origin, requestId: remove.requestId })).toMatchObject({
          workspace: { state: "partial", generation: 3 },
          pending: { delivery: "unfinished", completed: unknownDestroy ? [] : ["destroy"] },
          next: [
            { kind: "inspect", id: "apps:workspace:status" },
            { kind: "resume", id: "apps:workspace:remove", flags: { request: "original-remove" } },
          ],
        });
        if (scenario === "prune refused") {
          guardRefusal = new WorkspaceUnavailableError({
            reason: "prerequisite-missing",
            message: "The removal guard is unavailable.",
            remediation: "Restore the guard.",
          });
          const unavailable = yield* Effect.flip(h.run(remove));
          expect(unavailable).toMatchObject({
            _tag: "WorkspaceUnavailableError",
            reason: "prerequisite-missing",
            context: { receipt: { delivery: "unfinished", next: [{ kind: "inspect" }, { kind: "resume" }] } },
          });
          guardRefusal = new WorkspaceMachineError({
            reason: "denied",
            denial: "not-permitted",
            message: "The removal guard denied this request.",
            remediation: "Check the machine.",
          });
          const denied = yield* Effect.flip(h.run(remove));
          expect(denied).toMatchObject({
            _tag: "WorkspaceMachineError",
            denial: "not-permitted",
            context: { receipt: { delivery: "unfinished", next: [{ kind: "inspect" }] } },
          });
          guardRefusal = undefined;
          inspectionDigest = "c".repeat(64);
          holdGuard = true;
          const rechecking = yield* Effect.forkScoped(Effect.result(h.run(remove)));
          yield* Deferred.await(guarding);
          const busy = yield* Effect.flip(h.run(remove));
          expect(busy).toMatchObject({
            _tag: "WorkspaceAdmissionError",
            reason: "busy",
            context: { receipt: { delivery: "unfinished", completed: ["destroy"] } },
          });
          if (busy._tag !== "WorkspaceAdmissionError") return yield* busy;
          expect(busy.context?.receipt.next).toMatchObject([
            { kind: "inspect", id: "apps:workspace:status" },
            { kind: "resume", id: "apps:workspace:remove", flags: { request: remove.requestId } },
          ]);
          holdGuard = false;
          yield* Deferred.succeed(releaseGuard, undefined);
          expect(yield* Fiber.join(rechecking)).toMatchObject({
            _tag: "Success",
            success: { delivery: "settled", completed: ["destroy", "prune"] },
          });
          expect(h.checkouts.has(workspaceId)).toBe(false);
        }
        const resumed = yield* Effect.result(h.run(remove, hostTakeover ? h.origin : origin));
        expect(resumed).toMatchObject(
          unknownDestroy
            ? {
                _tag: "Failure",
                failure: { reason: "outcome-unknown", context: { receipt: { delivery: "unfinished" } } },
              }
            : {
                _tag: "Success",
                success: { delivery: "settled", completed: ["destroy", "prune"] },
              },
        );
        if (hostTakeover) expect(yield* Effect.result(h.run(remove, origin))).toEqual(resumed);
        expect(destroys).toBe(1);
      }),
    ),
);

test("a guarded changed refusal proven not to have deleted anything allows a new removal", () =>
  check(
    Effect.gen(function* () {
      let changedBeforeDestroy = true;
      const h = yield* fixture({
        before: ({ entry }) =>
          entry.step === "destroy" && changedBeforeDestroy ? Effect.fail(changed()) : Effect.void,
      });
      const create = h.create("one");
      const { workspaceId, name, machine, scope } = create;
      const base = { workspaceId, name, machine, scope };
      yield* h.run(create);
      yield* h.run({ ...base, method: "stop", generation: 1, requestId: "initial-stop" });
      const remove = { ...base, method: "remove", generation: 2, requestId: "first-remove" } as const;
      expect(yield* Effect.result(h.run(remove))).toMatchObject({
        _tag: "Failure",
        failure: { reason: "changed", context: { receipt: { delivery: "settled" } } },
      });
      changedBeforeDestroy = false;

      expect(yield* h.run({ ...remove, requestId: "guarded-repair", generation: 3 })).toMatchObject({
        delivery: "settled",
        completed: ["destroy", "prune"],
      });
      expect(h.checkouts.has(workspaceId)).toBe(false);
    }),
  ));
