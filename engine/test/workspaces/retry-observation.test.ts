import { expect, test } from "bun:test";
import { type WorkspaceIntent, intentDigest } from "@lando/engine/workspaces/intent";
import { makeWorkspaceTarget } from "@lando/engine/workspaces/target";
import { WorkspaceNotStartedError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber } from "effect";
import type { WorkspaceLifecycleCapability } from "../../src/workspaces/capabilities.ts";
import { builder, create, lost, onDisk, unexpected } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

test.each(["stop", "start"] as const)(
  "retry of a journaled %s uses current runtime state after an out-of-band reversal",
  (method) =>
    Effect.gen(function* () {
      const h = yield* fixture();
      const { workspaceId, name, machine, scope } = h.create("one");
      const selection = { origin: h.origin, scope, workspaceId };
      const identity = { workspaceId, name, machine, scope };
      yield* h.run(h.create("one"));
      if (method === "start") {
        yield* h.run({ ...identity, method: "stop", requestId: "initial-stop", generation: 1 });
      }
      const step = method === "stop" ? "stop" : "activate";
      const intent = {
        ...identity,
        method,
        requestId: `retry-${method}`,
        generation: method === "stop" ? 1 : 2,
      };
      const query = { ...selection, requestId: intent.requestId };
      const observing = yield* Deferred.make<void>();
      let performed = false;
      let pauseObservation = true;
      const lifecycle: WorkspaceLifecycleCapability = {
        perform: ({ entry }) =>
          Effect.gen(function* () {
            if (entry.step !== step || performed) {
              return yield* Effect.die(new Error("A journaled lifecycle step must not run again."));
            }
            performed = true;
            if (step === "stop") {
              h.running.delete(workspaceId);
              return { step };
            }
            h.running.add(workspaceId);
            return {
              step,
              activation: {
                trust: "none-required",
                services: ["app"],
                limits: { provider: "test", applied: true },
              },
            } as const;
          }),
        observe: () =>
          Effect.suspend(() =>
            performed && pauseObservation
              ? Deferred.succeed(observing, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(
                  h.running.has(workspaceId) ? { runtime: "running" } : { runtime: "stopped", drained: true },
                ),
          ),
        evidence: () => Effect.die(new Error("A journaled lifecycle step needs no evidence lookup.")),
        resolveMaintenanceStop: () => Effect.die(new Error("Maintenance stop is not part of this fixture.")),
        authorizeStart: () => Effect.void,
        authorizeUse: () => Effect.succeed({ check: Effect.succeed(true) }),
        guardRemoval: () => Effect.die(new Error("Removal is not part of this fixture.")),
      };
      const open = makeWorkspaceTarget({
        lifecycle,
        sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
      }).pipe(Effect.provide(h.storeContext));
      const dispatch = { origin: h.origin, intent, digest: intentDigest(intent) };
      const first = yield* open;
      const interrupted = yield* Effect.forkScoped(first.mutate(dispatch));
      yield* Deferred.await(observing).pipe(Effect.timeout("2 seconds"));
      yield* Fiber.interrupt(interrupted);
      expect((yield* h.target.status(query)).pending).toMatchObject({
        delivery: "unfinished",
        completed: [step],
      });

      if (method === "stop") h.running.add(workspaceId);
      else h.running.delete(workspaceId);
      pauseObservation = false;
      const reopened = yield* open;
      const failure = yield* Effect.flip(reopened.mutate(dispatch));
      const status = yield* reopened.status(query);
      if (method === "stop") {
        expect(failure).toMatchObject({ _tag: "WorkspaceUncertainError", reason: "outcome-unknown" });
        expect(status).toMatchObject({
          workspace: { state: "partial", generation: 2, claim: { cpus: 2 } },
          pending: { delivery: "unfinished", completed: ["stop"] },
        });
      } else {
        expect(failure).toMatchObject({ _tag: "WorkspaceNotStartedError", reason: "start-failed" });
        expect(status).toMatchObject({
          workspace: { state: "stopped", generation: 3 },
          pending: { delivery: "settled", completed: ["activate"], outcome: "start-failed" },
        });
        expect(status.workspace?.claim).toBeUndefined();
      }
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["revocation", "host stop"] as const)(
  "a lost partial SSH create reply followed by %s retains the client name and target offer slot",
  (mode) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const h = yield* fixture({
          after: ({ entry }) =>
            entry.step === "activate"
              ? Effect.fail(
                  new WorkspaceNotStartedError({
                    reason: "start-failed",
                    message: "Activation did not finish.",
                    remediation: "Check the workspace runtime.",
                  }),
                )
              : Effect.void,
        });
        const offer = {
          ...builder.offer,
          repository: h.repository,
          maxWorkspaces: 1,
          maxTransferBytes: create.maxTransferBytes,
          requireWorkspaceTrust: false,
          allow: [],
        };
        yield* h.target.publishOffer(offer);
        const client = yield* open();
        yield* client.bind({ ...builder, installationId: h.machine.installationId });
        const input = { ...create, machine: builder.alias };
        const sshOrigin = (intent: WorkspaceIntent) =>
          ({ origin: "ssh", installationId: intent.scope.installationId }) as const;
        const dispatch = (intent: WorkspaceIntent) => h.run(intent, sshOrigin(intent));
        const checkpoint = { delivery: "unfinished", completed: ["checkout"] };
        const lostReply = yield* Effect.flip(
          client.mutate(input, (intent) =>
            dispatch(intent).pipe(
              Effect.catchTag("WorkspaceNotStartedError", (error) => {
                expect(error.context?.receipt).toMatchObject({
                  ...checkpoint,
                  workspace: { state: "partial" },
                });
                return lost();
              }),
            ),
          ),
        );
        if (lostReply._tag !== "WorkspaceUncertainError" || !lostReply.context) return yield* lostReply;
        expect(lostReply.reason).toBe("response-lost");
        const { requestId, workspaceId } = lostReply.context.receipt;
        const { scope, machine } = yield* client.lookup(workspaceId);
        const query = { origin: { origin: "ssh", installationId: scope.installationId } as const, scope };
        const quota = { _tag: "WorkspaceAdmissionError", reason: "quota" };
        expect(yield* Effect.flip(h.run({ ...h.create("other"), scope }, query.origin))).toMatchObject(quota);
        if (mode === "host stop") {
          expect(
            yield* h.run({
              method: "stop",
              requestId: "native-stop",
              workspaceId,
              name: create.name,
              scope,
              machine,
              generation: 1,
            }),
          ).toMatchObject({ delivery: "settled", workspace: { state: "stopped", generation: 2 } });
          expect(yield* Effect.flip(h.run({ ...h.create("newcomer"), scope }, query.origin))).toMatchObject(
            quota,
          );
        } else {
          yield* h.target.revokeOffer(offer.label);
        }

        const retry = { method: "create", requestId } as const;
        const reopened = yield* open();
        const failure = yield* Effect.flip(reopened.mutate(retry, dispatch));
        const target = yield* makeWorkspaceTarget({}).pipe(Effect.provide(h.storeContext));
        const status = yield* target.status({ ...query, workspaceId, requestId });
        if (mode === "host stop") {
          const stopped = { workspaceId, name: create.name, state: "stopped", generation: 2 };
          expect(status).toMatchObject({
            pending: { requestId, delivery: "settled", outcome: "stale" },
            workspace: stopped,
          });
          const persisted = yield* open();
          const rows = yield* persisted.list;
          expect(rows).toMatchObject([stopped]);
          expect(rows[0]?.pendingRequests).toEqual([]);
          expect(failure).toMatchObject({
            _tag: "WorkspaceRequestError",
            reason: "stale",
            context: {
              receipt: { workspaceId, requestId, delivery: "settled", workspace: stopped, next: [] },
            },
          });
        } else {
          expect(failure).toMatchObject({
            _tag: "WorkspaceMachineError",
            denial: "revoked",
            context: { receipt: { ...checkpoint, workspaceId, requestId } },
          });
          expect(yield* reopened.list).toMatchObject([
            { workspaceId, name: create.name, pendingRequests: [retry] },
          ]);
          expect(status).toMatchObject({
            pending: { ...checkpoint, requestId },
            workspace: { workspaceId, name: create.name, state: "partial" },
          });
          expect(
            yield* Effect.flip(target.publishOffer({ ...offer, generation: "replacement" })),
          ).toMatchObject({
            _tag: "WorkspaceMachineError",
            reason: "offer-exists",
          });
        }
        expect(yield* Effect.flip(reopened.mutate(create, unexpected))).toMatchObject({
          _tag: "WorkspaceRequestError",
          reason: "name-in-use",
        });
        expect(yield* target.list(query)).toMatchObject([{ workspaceId }]);
      }).pipe(Effect.scoped),
    )(),
);

test(
  "a client releases its pending name after status recovers a lost first denial",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const h = yield* fixture();
      yield* h.target.publishOffer({
        ...builder.offer,
        repository: h.repository,
        maxWorkspaces: 1,
        maxTransferBytes: create.maxTransferBytes,
        requireWorkspaceTrust: false,
        allow: [],
      });
      const client = yield* open();
      yield* client.bind({ ...builder, installationId: h.machine.installationId });
      const ssh = ({ scope }: Pick<WorkspaceIntent, "scope">) =>
        ({ origin: "ssh", installationId: scope.installationId }) as const;
      const input = { ...create, machine: builder.alias };
      yield* client.mutate({ ...input, name: "holder" }, (intent) => h.run(intent, ssh(intent)));
      yield* h.target.revokeOffer(builder.offer.label);
      const failure = yield* Effect.flip(
        client.mutate(input, (intent) =>
          h.run(intent, ssh(intent)).pipe(Effect.catchTag("WorkspaceMachineError", lost)),
        ),
      );
      expect(failure).toMatchObject({ _tag: "WorkspaceUncertainError", reason: "response-lost" });
      const reopened = yield* open();
      yield* reopened.status(create.name, (query) => h.target.status({ ...query, origin: ssh(query) }));
      expect((yield* reopened.list).map(({ name }) => name)).toEqual(["holder"]);
    }).pipe(Effect.scoped),
  ),
);
