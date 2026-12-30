import { expect, test } from "bun:test";
import { WorkspaceMachineError, WorkspaceNotStartedError, WorkspaceUncertainError } from "@lando/sdk/errors";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { Effect, Exit } from "effect";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { recoveryActions } from "../../src/workspaces/receipts.ts";
import { builder, create, lost, offline, onDisk, settled, unexpected } from "./client-fixture.ts";

const remote = { ...create, machine: builder.alias };
const checkpoint = (intent: WorkspaceIntent): WorkspaceReceipt => ({
  ...settled(intent, { state: "partial" }),
  delivery: "unfinished",
  completed: ["worktree"],
  next: recoveryActions(intent),
});

test.each([
  ["checkpoint", "unfinished"],
  ["activation failure", "unfinished"],
  ["first hello", "unknown"],
  ["first hello after overlapping retry", "unknown"],
  ["retry hello", "unknown"],
  ["retry hello after a known checkpoint", "unfinished"],
] as const)("a late %s retains delivery evidence after the client forgets its binding", (reply, delivery) =>
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const other = yield* open();
      yield* client.bind(builder);
      const retry = yield* Effect.gen(function* () {
        if (reply === "retry hello after a known checkpoint") {
          const first = yield* client.mutate(remote, (intent) => Effect.succeed(checkpoint(intent)));
          expect(first.delivery).toBe("unfinished");
          return { method: "create", requestId: first.requestId } as const;
        }
        if (reply !== "retry hello") return remote;
        const first = yield* Effect.flip(client.mutate(remote, lost));
        if (!(first instanceof WorkspaceUncertainError) || !first.context) return yield* Effect.die(first);
        expect(first.context.receipt.delivery).toBe("unknown");
        return { method: "create", requestId: first.context.receipt.requestId } as const;
      });

      const answer = yield* Effect.exit(
        client.mutate(retry, (intent: WorkspaceIntent) =>
          Effect.gen(function* () {
            if (reply === "first hello after overlapping retry") {
              yield* other
                .mutate({ method: "create", requestId: intent.requestId }, (resent) =>
                  Effect.succeed(checkpoint(resent)),
                )
                .pipe(Effect.orDie);
              const known = yield* other.status(
                intent.workspaceId,
                () => Effect.succeed({ workspaceId: intent.workspaceId, next: [] }),
                intent.requestId,
              );
              expect(known.pending).toMatchObject({ requestId: intent.requestId, delivery: "unfinished" });
            }
            expect(yield* other.unbind(builder.alias, true).pipe(Effect.orDie)).toEqual([intent.workspaceId]);
            switch (reply) {
              case "checkpoint":
                return checkpoint(intent);
              case "activation failure":
                return yield* new WorkspaceNotStartedError({
                  reason: "start-failed",
                  message: "Activation did not finish.",
                  remediation: "Inspect the checkpoint.",
                  context: { receipt: checkpoint(intent) },
                });
              case "first hello":
              case "first hello after overlapping retry":
                return yield* offline();
              case "retry hello":
              case "retry hello after a known checkpoint":
                return yield* new WorkspaceMachineError({
                  reason: "unreachable",
                  message: "Retry did not reach the peer.",
                  remediation: "Check the connection.",
                  context: {
                    receipt: {
                      requestId: intent.requestId,
                      workspaceId: intent.workspaceId,
                      method: intent.method,
                      delivery: "undelivered",
                      next: [],
                    },
                  },
                });
            }
          }),
        ),
      );
      let receipt: WorkspaceReceipt;
      if (Exit.isSuccess(answer)) {
        expect(reply).toBe("checkpoint");
        receipt = answer.value;
      } else {
        const error = yield* Effect.flip(answer);
        if (
          !(error instanceof WorkspaceMachineError || error instanceof WorkspaceNotStartedError) ||
          !error.context
        )
          return yield* Effect.die(error);
        expect(error.reason).toBe(reply === "activation failure" ? "start-failed" : "unreachable");
        receipt = error.context.receipt;
      }
      expect(receipt).toMatchObject({
        delivery,
        next: [],
        ...(reply === "checkpoint" || reply === "activation failure" ? { completed: ["worktree"] } : {}),
      });
      const reopened = yield* open();
      expect(yield* reopened.list).toEqual([]);
      expect(
        yield* Effect.flip(reopened.mutate({ method: "create", requestId: receipt.requestId }, unexpected)),
      ).toMatchObject({ reason: "unknown-request" });
    }),
  )(),
);
