import { expect, test } from "bun:test";
import type { WorkspaceScope } from "@lando/engine/workspaces/intent";
import { makeWorkspaceTarget } from "@lando/engine/workspaces/target";
import { StateStoreError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { builder, create, lost, onDisk } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

const peer = (scope: WorkspaceScope) => ({ origin: "ssh", installationId: scope.installationId }) as const;

const offeredTarget = Effect.gen(function* () {
  const h = yield* fixture({
    before: ({ entry }) =>
      entry.step === "stop"
        ? Effect.fail(new StateStoreError({ reason: "io", operation: "mutate", remediation: "Retry later." }))
        : Effect.void,
  });
  yield* h.target.publishOffer({
    ...builder.offer,
    repository: h.repository,
    maxWorkspaces: 2,
    maxTransferBytes: create.maxTransferBytes,
    requireWorkspaceTrust: false,
    allow: [],
  });
  return {
    ...h,
    binding: { ...builder, installationId: h.machine.installationId },
    reopen: makeWorkspaceTarget({}).pipe(Effect.provide(h.storeContext)),
  };
});

test.each(["host-native", "TTL"] as const)(
  "client status reports the generation of a %s shutdown attempt without leaking a request ID",
  (source) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const h = yield* offeredTarget;
        const client = yield* open();
        yield* client.bind(h.binding);
        const { workspaceId } = yield* client.mutate(
          { ...create, machine: builder.alias, ...(source === "TTL" && { ttlMs: 10_000 }) },
          (intent) => h.run(intent, peer(intent.scope)),
        );
        const { info } = yield* client.lookup(workspaceId);
        expect(info.generation).toBe(1);

        if (source === "TTL") {
          yield* TestClock.adjust("11 seconds");
          const other = yield* h.run(h.create("other"));
          expect(other.warnings).toContain("reconcile-failed");
        } else {
          const error = yield* Effect.flip(
            h.run({
              method: "stop",
              requestId: "host-stop",
              workspaceId,
              name: info.name,
              scope: h.scope,
              machine: h.machine,
              generation: 1,
            }),
          );
          expect(error._tag).toBe("StateStoreError");
        }

        const reopened = yield* open();
        const reader = yield* h.reopen;
        const refreshed = yield* Effect.result(
          reopened.status(workspaceId, (query) => reader.status({ ...query, origin: peer(query.scope) })),
        );
        const workspace =
          source === "TTL"
            ? { generation: 1, state: "running", expired: true, claim: { cpus: 2 } }
            : { generation: 2, state: "stopping" };
        expect(refreshed).toMatchObject({
          _tag: "Success",
          success: { workspace, next: [] },
        });
        if (refreshed._tag === "Failure") return yield* refreshed.failure;
        expect(refreshed.success.pending).toBeUndefined();
        expect(refreshed.success.workspace?.pending).toBeUndefined();
        const afterStatus = yield* open();
        expect((yield* afterStatus.lookup(workspaceId)).info.generation).toBe(workspace.generation);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    )(),
);

test(
  "request-specific status recovers a scoped checkpoint without exposing it outside that scope",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const h = yield* offeredTarget;
      const client = yield* open();
      yield* client.bind(h.binding);
      const { workspaceId } = yield* client.mutate({ ...create, machine: builder.alias }, (intent) =>
        h.run(intent, peer(intent.scope)),
      );
      const error = yield* Effect.flip(
        client.mutate({ method: "stop", workspace: workspaceId }, (intent) =>
          h.run(intent, peer(intent.scope)).pipe(Effect.catchTag("StateStoreError", lost)),
        ),
      );
      if (error._tag !== "WorkspaceUncertainError" || !error.context) return yield* error;
      const { requestId } = error.context.receipt;
      yield* h.target.revokeOffer(builder.offer.label);
      const reader = yield* h.reopen;
      const reopened = yield* open();

      const scoped = yield* reopened.status(workspaceId, (query) =>
        reader.status({ ...query, origin: peer(query.scope) }),
      );
      expect(scoped.pending).toEqual({ requestId, method: "stop", delivery: "unfinished", completed: [] });
      const host = { workspaceId, origin: h.origin, scope: h.scope };
      const unrequested = yield* reader.status(host);
      expect(unrequested.pending).toBeUndefined();
      expect(unrequested.workspace?.pending).toBeUndefined();
      expect(unrequested.next).toEqual([]);
      const foreign = yield* reader.status({ ...host, requestId, method: "stop" });
      expect(foreign.pending).toEqual({ requestId, method: "stop", delivery: "unknown" });
      expect(foreign.workspace?.pending).toBeUndefined();
      expect(foreign.next).toEqual([]);
    }).pipe(Effect.scoped),
  ),
);
