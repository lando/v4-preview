import { expect, test } from "bun:test";
import { WorkspaceMachineError, WorkspaceNotStartedError, WorkspaceRequestError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber } from "effect";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { builder, create, lost, onDisk } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

const helloDenied = () =>
  new WorkspaceMachineError({
    reason: "denied",
    denial: "unsupported-version",
    message: "Unsupported workspace protocol.",
    remediation: "Upgrade the workspace peer.",
  });

const remote = { ...create, machine: builder.alias };
const ssh = ({ scope }: Pick<WorkspaceIntent, "scope">) =>
  ({ origin: "ssh", installationId: scope.installationId }) as const;

const targetPeer = (settings?: Parameters<typeof fixture>[0]) =>
  Effect.gen(function* () {
    const h = yield* fixture(settings);
    yield* h.target.publishOffer({
      ...builder.offer,
      repository: h.repository,
      maxWorkspaces: 1,
      maxTransferBytes: create.maxTransferBytes,
      requireWorkspaceTrust: false,
      allow: [],
    });
    return {
      ...h,
      binding: { ...builder, installationId: h.machine.installationId },
      dispatch: (intent: WorkspaceIntent) => h.run(intent, ssh(intent)),
    };
  });

test(
  "a denied hello frees the name but cannot replay the undelivered request after upgrade",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const peer = yield* targetPeer();
      const client = yield* open();
      yield* client.bind(peer.binding);
      const denied = yield* Effect.flip(client.mutate(remote, helloDenied));
      if (!(denied instanceof WorkspaceMachineError) || !denied.context) return yield* Effect.die(denied);
      const { requestId, workspaceId } = denied.context.receipt;
      const reopened = yield* open();
      const replay = yield* Effect.result(reopened.mutate({ method: "create", requestId }, peer.dispatch));
      expect({
        denial: denied.denial,
        receipt: { delivery: denied.context.receipt.delivery, next: denied.context.receipt.next },
        replay: replay._tag === "Failure" ? replay.failure : replay.success,
        worktreeCreated: peer.worktrees.has(workspaceId),
        recorded: yield* reopened.list,
      }).toMatchObject({
        denial: "unsupported-version",
        receipt: { delivery: "undelivered", next: [] },
        replay: { _tag: "WorkspaceRequestError", reason: "invalid-state" },
        worktreeCreated: false,
        recorded: [],
      });
      const created = yield* reopened.mutate(remote, peer.dispatch);
      expect(created.workspaceId).not.toBe(workspaceId);
      expect(yield* reopened.list).toMatchObject([{ workspaceId: created.workspaceId, state: "running" }]);
    }).pipe(Effect.scoped),
  ),
);

test.each(["unknown", "unfinished"] as const)(
  "a late denied hello keeps the name and target evidence after a racing %s create",
  (delivery) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const peer = yield* targetPeer({
          after: ({ entry }) =>
            delivery === "unfinished" && entry.step === "activate"
              ? Effect.fail(
                  new WorkspaceNotStartedError({
                    reason: "start-failed",
                    message: "Activation did not finish.",
                    remediation: "Retry activation.",
                  }),
                )
              : Effect.void,
        });
        const client = yield* open();
        yield* client.bind(peer.binding);
        const hello = yield* Deferred.make<WorkspaceIntent>();
        const release = yield* Deferred.make<void>();
        const first = yield* Effect.forkScoped(
          Effect.flip(
            client.mutate(remote, (intent) =>
              Deferred.succeed(hello, intent).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(Effect.suspend(helloDenied)),
              ),
            ),
          ),
        );
        const { requestId, workspaceId, scope } = yield* Deferred.await(hello).pipe(
          Effect.timeout("2 seconds"),
        );
        const retry = { method: "create", requestId } as const;
        const reopened = yield* open();
        const prior = yield* Effect.flip(
          reopened.mutate(retry, (intent) =>
            delivery === "unfinished"
              ? peer.dispatch(intent)
              : peer.dispatch(intent).pipe(Effect.andThen(lost())),
          ),
        );
        if (!(prior instanceof WorkspaceNotStartedError) && delivery === "unfinished") {
          return yield* Effect.die(prior);
        }
        expect("context" in prior && prior.context?.receipt).toMatchObject({
          delivery,
          ...(delivery === "unfinished" && { completed: ["worktree", "clear-staging"] }),
        });
        yield* Deferred.succeed(release, undefined);
        const denied = yield* Fiber.join(first);
        const again = yield* Effect.flip(reopened.mutate(retry, helloDenied));
        const expected = {
          _tag: "WorkspaceMachineError",
          denial: "unsupported-version",
          context: {
            receipt: { requestId, workspaceId, delivery, next: [{ kind: "inspect" }, { kind: "resume" }] },
          },
        };
        expect({
          denied,
          again,
          recorded: yield* reopened.list,
          reuse: yield* Effect.flip(reopened.mutate(remote, peer.dispatch)),
        }).toMatchObject({
          denied: expected,
          again: expected,
          recorded: [
            {
              workspaceId,
              pendingRequests: [retry],
              state: delivery === "unfinished" ? "partial" : "pending",
            },
          ],
          reuse: { reason: "name-in-use" },
        });
        expect(
          yield* peer.target.status({ origin: ssh({ scope }), scope, requestId, workspaceId }),
        ).toMatchObject({
          workspace: { workspaceId, state: delivery === "unfinished" ? "partial" : "running" },
          pending: { delivery: delivery === "unfinished" ? "unfinished" : "settled" },
        });
      }).pipe(Effect.scoped),
    )(),
);

test(
  "a bare revoked denial keeps an unknown create inspectable without offering resume on retry",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const peer = yield* targetPeer();
      yield* client.bind(peer.binding);
      const denied = () =>
        new WorkspaceMachineError({
          reason: "denied",
          denial: "revoked",
          message: "The offer was revoked.",
          remediation: "Check the offer on the target.",
        });
      const failure = yield* Effect.flip(client.mutate(remote, denied));
      if (!(failure instanceof WorkspaceMachineError) || !failure.context) return yield* Effect.die(failure);
      const { requestId, workspaceId, delivery } = failure.context.receipt;
      expect(delivery).toBe("unknown");
      const retry = { method: "create", requestId } as const;

      const refused = yield* Effect.flip(client.mutate(retry, denied));
      if (!(refused instanceof WorkspaceMachineError) || !refused.context) return yield* Effect.die(refused);
      const receipt = refused.context.receipt;
      expect(refused.denial).toBe("revoked");
      expect(receipt).toMatchObject({ requestId, workspaceId, delivery: "unknown" });
      expect(receipt.next.map(({ kind }) => kind)).toEqual(["inspect"]);
      expect(receipt.workspace).toBeUndefined();
      expect(yield* client.list).toMatchObject([{ workspaceId, pendingRequests: [retry] }]);
      yield* client.mutate(retry, peer.dispatch);
      expect(yield* client.list).toMatchObject([{ workspaceId, state: "running" }]);
    }).pipe(Effect.scoped),
  ),
);

test(
  "a method denial with a settled target receipt is replayable",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const peer = yield* targetPeer();
      const client = yield* open();
      yield* client.bind(peer.binding);
      const holder = yield* client.mutate({ ...remote, name: "holder" }, peer.dispatch);
      yield* peer.target.revokeOffer(builder.offer.label);
      const failure = yield* Effect.flip(client.mutate(remote, peer.dispatch));
      if (!(failure instanceof WorkspaceMachineError) || !failure.context) return yield* Effect.die(failure);
      const { requestId } = failure.context.receipt;
      expect(failure).toMatchObject({ denial: "revoked", context: { receipt: { delivery: "settled" } } });
      expect(yield* client.list).toMatchObject([{ workspaceId: holder.workspaceId }]);
      const replay = yield* Effect.flip(client.mutate({ method: "create", requestId }, peer.dispatch));
      expect(replay).toMatchObject({
        denial: "revoked",
        context: { receipt: { ...failure.context.receipt, delivery: "settled" } },
      });
    }).pipe(Effect.scoped),
  ),
);

test(
  "a bare removed error cannot erase a recorded workspace",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const peer = yield* targetPeer();
      const client = yield* open();
      yield* client.bind(peer.binding);
      const { workspaceId } = yield* client.mutate(remote, peer.dispatch);
      const failure = yield* Effect.flip(
        client.mutate({ method: "stop", workspace: workspaceId }, () =>
          Effect.fail(
            new WorkspaceRequestError({
              reason: "removed",
              message: "Workspace removed.",
              remediation: "Check the target.",
            }),
          ),
        ),
      );
      expect(failure).toMatchObject({ reason: "removed" });
      expect(yield* client.list).toMatchObject([
        { workspaceId, state: "running", pendingRequests: [{ method: "stop" }] },
      ]);
    }).pipe(Effect.scoped),
  ),
);
