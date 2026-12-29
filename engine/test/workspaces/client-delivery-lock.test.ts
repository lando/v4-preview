import { expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { WorkspaceMachineError } from "@lando/sdk/errors";
import { Deferred, Effect, Exit, Fiber } from "effect";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { builder, create, onDisk, settled } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

test.each(["valid", "foreign", "placeholder"] as const)(
  "a %s successful reply is handled safely when the ledger cannot be locked",
  (reply) =>
    onDisk(({ open, path }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const result = yield* Effect.exit(
          client.mutate(create, (intent) =>
            Effect.promise(async () => {
              await rm(`${path}.lck`, { force: true });
              await mkdir(`${path}.lck`);
              return {
                ...settled(intent, { ...(reply === "placeholder" && { state: "pending" }) }),
                ...(reply === "foreign" && { requestId: "foreign" }),
              };
            }),
          ),
        );
        if (Exit.isSuccess(result)) return yield* Effect.die("expected the client to fail");
        const outcome = failureOutcomeFromCause(result.cause);
        const row = (yield* client.list)[0];
        const pending = row?.pendingRequests[0];
        if (!row || !pending)
          return yield* Effect.die("the ledger should still have the original reservation");
        if (reply === "valid") {
          expect(outcome.error).toMatchObject({
            _tag: "StateStoreError",
            reason: "path",
            path: `${path}.lck`,
          });
          expect(outcome.workspaceReceipt).toMatchObject({
            workspaceId: row.workspaceId,
            requestId: pending.requestId,
            delivery: "settled",
            next: [],
            workspace: { state: "running", generation: 1 },
          });
        } else {
          expect(outcome.error).toMatchObject({ _tag: "WorkspaceMachineError", reason: "protocol" });
          expect(outcome.workspaceReceipt).toBeUndefined();
        }
      }),
    )(),
);

test(
  "a failed ledger lock cannot turn a late hello denial into proof of non-delivery",
  onDisk(({ open, path }) =>
    Effect.gen(function* () {
      const peer = yield* fixture();
      yield* peer.target.publishOffer({
        ...builder.offer,
        repository: peer.repository,
        maxWorkspaces: 1,
        maxTransferBytes: create.maxTransferBytes,
        requireWorkspaceTrust: false,
        allow: [],
      });
      const client = yield* open();
      yield* client.bind({ ...builder, installationId: peer.machine.installationId });
      const hello = yield* Deferred.make<WorkspaceIntent>();
      const release = yield* Deferred.make<void>();
      const first = yield* Effect.forkScoped(
        Effect.exit(
          client.mutate({ ...create, machine: builder.alias }, (intent) =>
            Deferred.succeed(hello, intent).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(
                Effect.fail(
                  new WorkspaceMachineError({
                    reason: "denied",
                    denial: "unsupported-version",
                    message: "Unsupported protocol.",
                    remediation: "Upgrade the peer.",
                  }),
                ),
              ),
            ),
          ),
        ),
      );
      const { requestId, workspaceId } = yield* Deferred.await(hello).pipe(Effect.timeout("2 seconds"));
      const other = yield* open();
      const delivered = yield* other.mutate({ method: "create", requestId }, (intent) =>
        peer.run(intent, { origin: "ssh", installationId: intent.scope.installationId }),
      );
      expect(delivered).toMatchObject({ delivery: "settled", workspace: { state: "running" } });
      yield* Effect.promise(async () => {
        await rm(`${path}.lck`, { force: true });
        await mkdir(`${path}.lck`);
      });
      yield* Deferred.succeed(release, undefined);

      const result = yield* Fiber.join(first);
      if (Exit.isSuccess(result)) return yield* Effect.die("expected a hello denial");
      const outcome = failureOutcomeFromCause(result.cause);
      expect(outcome.error).toMatchObject({
        _tag: "WorkspaceMachineError",
        denial: "unsupported-version",
        context: { receipt: { requestId, workspaceId, delivery: "unknown", next: [{ kind: "inspect" }] } },
      });
      expect(outcome.additionalErrors).toMatchObject([
        { role: "cleanup", error: { _tag: "StateStoreError", reason: "path" } },
      ]);
      expect(yield* other.list).toMatchObject([{ workspaceId, state: "running" }]);
    }).pipe(Effect.scoped),
  ),
);
