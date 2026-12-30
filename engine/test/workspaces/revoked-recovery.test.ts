import { expect, test } from "bun:test";
import { join } from "node:path";
import type { workspaceClient } from "@lando/engine/workspaces/client";
import type { WorkspaceIntent } from "@lando/engine/workspaces/intent";
import { WorkspaceNotStartedError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber } from "effect";
import { builder, create, lost, onDisk } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

const ssh = ({ scope }: Pick<WorkspaceIntent, "scope">) =>
  ({ origin: "ssh", installationId: scope.installationId }) as const;

const checkpoint = (client: Effect.Success<ReturnType<typeof workspaceClient>>, method: "create" | "start") =>
  Effect.gen(function* () {
    let activationFails = method === "create";
    const h = yield* fixture({
      after: ({ entry }) =>
        entry.step === "activate" && activationFails
          ? Effect.fail(
              new WorkspaceNotStartedError({
                reason: "start-failed",
                message: "Activation did not finish.",
                remediation: "Check workspace status.",
              }),
            )
          : Effect.void,
    });
    yield* h.target.publishOffer({
      ...builder.offer,
      repository: h.repository,
      maxWorkspaces: 1,
      maxTransferBytes: create.maxTransferBytes,
      requireWorkspaceTrust: false,
      allow: [],
    });
    yield* client.bind({ ...builder, installationId: h.machine.installationId });
    const dispatch = (intent: WorkspaceIntent) => h.run(intent, ssh(intent));
    const input = { ...create, machine: builder.alias };
    const activation =
      method === "create"
        ? input
        : yield* Effect.gen(function* () {
            const { workspaceId } = yield* client.mutate(input, dispatch);
            yield* client.mutate({ method: "stop", workspace: workspaceId }, dispatch);
            activationFails = true;
            return { method, workspace: workspaceId };
          });
    const failure = yield* Effect.flip(client.mutate(activation, dispatch));
    if (!(failure instanceof WorkspaceNotStartedError) || !failure.context) return yield* failure;
    const { workspaceId, requestId, delivery, next } = failure.context.receipt;
    expect(delivery).toBe("unfinished");
    expect(next.map(({ kind, id }) => `${kind}:${id}`).sort()).toEqual([
      "inspect:apps:workspace:status",
      `resume:apps:workspace:${method}`,
      "supersede:apps:workspace:start",
      "supersede:apps:workspace:stop",
    ]);
    const read = (query: Omit<Parameters<typeof h.target.status>[0], "origin">) =>
      h.target.status({ ...query, origin: ssh(query) });
    const activeStatus = yield* client.status(workspaceId, read);
    yield* h.target.revokeOffer(builder.offer.label);
    return { client, dispatch, h, read, requestId, workspaceId, activeStatus };
  });

test.each(["create", "start"] as const)("revoked SSH %s denial offers retirement, not resume", (method) =>
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const { client, dispatch, requestId, workspaceId } = yield* checkpoint(yield* open(), method);

      const request: Parameters<typeof client.mutate>[0] =
        method === "create" ? { method: "create", requestId } : { method: "start", requestId };
      const failure = yield* Effect.flip(client.mutate(request, dispatch));

      expect(failure).toMatchObject({
        _tag: "WorkspaceMachineError",
        denial: "revoked",
        context: { receipt: { requestId, delivery: "unfinished" } },
      });
      if (failure._tag !== "WorkspaceMachineError" || !failure.context) return yield* failure;
      const { workspace, warnings, next } = failure.context.receipt;
      expect(workspace).toBeUndefined();
      expect(warnings).toBeUndefined();
      expect(
        next.map(({ kind, id, args }) => ({ kind, id, args })).sort((a, b) => a.kind.localeCompare(b.kind)),
      ).toEqual([
        { kind: "inspect", id: "apps:workspace:status", args: { workspace: workspaceId } },
        { kind: "supersede", id: "apps:workspace:stop", args: { workspace: workspaceId } },
      ]);
    }).pipe(Effect.scoped),
  )(),
);

test.each(["create", "start"] as const)(
  "native and SSH %s status after revocation offer retirement, not resume",
  (method) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const { client, h, read, requestId, workspaceId } = yield* checkpoint(yield* open(), method);
        const { scope } = yield* client.lookup(workspaceId);
        const native = yield* h.target.status({ origin: h.origin, scope, workspaceId, requestId, method });
        expect(native.workspace).toMatchObject({
          workspaceId,
          directory: join(h.root, `tree-${workspaceId}`),
        });
        expect(native.next.map(({ kind, id }) => `${kind}:${id}`).sort()).toEqual([
          "inspect:apps:workspace:status",
          "supersede:apps:workspace:stop",
        ]);

        const status = yield* client.status(workspaceId, read);

        expect(status.pending).toMatchObject({ requestId, method, delivery: "unfinished" });
        expect(status.next.map(({ kind, id }) => `${kind}:${id}`).sort()).toEqual([
          "inspect:apps:workspace:status",
          "supersede:apps:workspace:stop",
        ]);
        expect(status.workspace).toMatchObject({ workspaceId, name: create.name, state: "partial" });
        expect(status.workspace?.directory).toBeUndefined();
      }).pipe(Effect.scoped),
    )(),
);

test.each(["before", "after"] as const)(
  "an unanswered retry sent %s the target's revoked denial cannot offer resume",
  (send) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const { client, dispatch, requestId, workspaceId } = yield* checkpoint(yield* open(), "create");
        const retry = { method: "create", requestId } as const;
        const sent = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const inFlight = Effect.flip(
          client.mutate(retry, () =>
            Deferred.succeed(sent, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(lost()),
            ),
          ),
        );
        const previous = send === "before" ? yield* Effect.forkScoped(inFlight) : undefined;
        if (previous) yield* Deferred.await(sent).pipe(Effect.timeout("2 seconds"));
        expect(yield* Effect.flip(client.mutate(retry, dispatch))).toMatchObject({
          denial: "revoked",
          context: { receipt: { requestId, workspaceId, delivery: "unfinished" } },
        });
        yield* Deferred.succeed(release, undefined);
        const reopened = yield* open();

        const failure = previous
          ? yield* Fiber.join(previous)
          : yield* Effect.flip(reopened.mutate(retry, lost));

        expect(failure).toMatchObject({
          reason: "response-lost",
          context: {
            receipt: { requestId, workspaceId, delivery: "unfinished", next: [{ kind: "inspect" }] },
          },
        });
      }).pipe(Effect.scoped),
    )(),
);

test(
  "a stale target status cannot restore resume after a revoked denial",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const { client, dispatch, workspaceId, requestId, activeStatus } = yield* checkpoint(
        yield* open(),
        "start",
      );
      expect(activeStatus.next.map(({ kind, id }) => `${kind}:${id}`).sort()).toEqual([
        "inspect:apps:workspace:status",
        "resume:apps:workspace:start",
        "supersede:apps:workspace:start",
        "supersede:apps:workspace:stop",
      ]);
      const started = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      const status = yield* Effect.forkScoped(
        client.status(workspaceId, () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(reply)),
            Effect.as(activeStatus),
          ),
        ),
      );
      yield* Deferred.await(started).pipe(Effect.timeout("2 seconds"));
      expect(yield* Effect.flip(client.mutate({ method: "start", requestId }, dispatch))).toMatchObject({
        denial: "revoked",
      });
      yield* Deferred.succeed(reply, undefined);

      const observed = yield* Fiber.join(status);

      expect(observed.pending).toMatchObject({ requestId, delivery: "unfinished" });
      expect(observed.next.map(({ kind, id }) => `${kind}:${id}`).sort()).toEqual([
        "inspect:apps:workspace:status",
        "supersede:apps:workspace:stop",
      ]);
    }).pipe(Effect.scoped),
  ),
);

test(
  "client status preserves an authoritative empty list of checkpoint actions",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const { client, read, requestId, workspaceId } = yield* checkpoint(yield* open(), "create");

      const status = yield* client.status(workspaceId, (query) =>
        read(query).pipe(Effect.map((reply) => ({ ...reply, next: [] }))),
      );

      expect(status.pending?.delivery).toBe("unfinished");
      expect(status.next).toEqual([]);
      const reopened = yield* open();
      const unanswered = yield* Effect.flip(reopened.mutate({ method: "create", requestId }, lost));
      expect(unanswered).toMatchObject({
        reason: "response-lost",
        context: { receipt: { next: [{ kind: "inspect" }, { kind: "resume" }] } },
      });
    }).pipe(Effect.scoped),
  ),
);

test(
  "retry and status agree that a stop superseded a revoked SSH checkpoint",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const { client, dispatch, read, requestId, workspaceId } = yield* checkpoint(yield* open(), "create");
      expect(yield* client.mutate({ method: "stop", workspace: workspaceId }, dispatch)).toMatchObject({
        delivery: "settled",
        workspace: { state: "stopped" },
      });

      const retry = yield* Effect.flip(client.mutate({ method: "create", requestId }, dispatch));

      expect(retry).toMatchObject({
        _tag: "WorkspaceRequestError",
        reason: "stale",
        context: { receipt: { requestId, delivery: "settled" } },
      });
      expect((yield* client.list)[0]?.pendingRequests).toEqual([]);
      const status = yield* client.status(workspaceId, read, requestId);
      expect(status.pending).toMatchObject({ requestId, delivery: "settled", outcome: "stale" });
    }).pipe(Effect.scoped),
  ),
);
