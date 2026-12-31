import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { annotateFailureContext, failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import { ProviderInternalError, WorkspaceNotStartedError } from "@lando/sdk/errors";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { Cause, Effect, Exit } from "effect";
import { workspaceClient } from "../../src/workspaces/client.ts";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { receiptFromOwnerCause } from "../../src/workspaces/owner-failure.ts";
import { recoveryActions } from "../../src/workspaces/receipts.ts";
import { create, onDisk, settled, succeed } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

test.each(["controller", "owner"] as const)(
  "a delayed target %s failure reports one reconciled receipt",
  (kind) =>
    Effect.gen(function* () {
      const provider = new ProviderInternalError({
        operation: "activate",
        providerId: "test",
        message: "Activation diagnostic",
        remediation: "Check runtime.",
      });
      const cleanup = new ProviderInternalError({
        operation: "cleanup",
        providerId: "test",
        message: "Cleanup diagnostic",
        remediation: "Check runtime.",
      });
      const activation = new WorkspaceNotStartedError({
        reason: "start-failed",
        message: "Activation failed.",
        remediation: "Check the checkpoint.",
      });
      const peer = yield* fixture({
        after: ({ entry }) =>
          entry.step === "activate"
            ? Effect.failCause(
                annotateFailureContext(
                  mergeFailure(
                    Cause.fail(kind === "controller" ? activation : provider),
                    Cause.fail(cleanup),
                    "cleanup",
                  ),
                  { phase: "activate" },
                ),
              )
            : Effect.void,
      });
      yield* Effect.promise(() => mkdir(peer.repository.root));
      const open = workspaceClient(peer.repository.root).pipe(Effect.provide(peer.storeContext));
      const client = yield* open;
      const other = yield* open;
      const read = (query: Omit<Parameters<typeof peer.target.status>[0], "origin">) =>
        peer.target.status({ ...query, origin: peer.origin });
      const response = yield* Effect.exit(
        client.mutate(create, (intent) =>
          Effect.gen(function* () {
            const live = yield* Effect.exit(peer.run(intent));
            if (Exit.isSuccess(live)) return yield* Effect.die("expected a checkpoint");
            expect(receiptFromOwnerCause(live.cause)).toMatchObject({ delivery: "unfinished" });
            const observed = yield* other.status(intent.workspaceId, read);
            expect(observed.pending).toMatchObject({ delivery: "unfinished" });
            yield* other
              .mutate({ method: "stop", workspace: intent.workspaceId }, (stop) => peer.run(stop))
              .pipe(Effect.orDie);
            return yield* Effect.failCause(live.cause);
          }),
        ),
      );
      if (Exit.isSuccess(response)) return yield* Effect.die("expected the original failure");
      const attached = receiptFromOwnerCause(response.cause);
      expect(attached).toMatchObject({ delivery: "settled", next: [] });
      const primary = yield* Effect.flip(response);
      if (kind === "controller") {
        if (!(primary instanceof WorkspaceNotStartedError)) return yield* Effect.die(primary);
        expect(primary.reason).toBe("start-failed");
        expect(primary.context?.receipt).toEqual(attached);
      } else {
        expect(primary).toBe(provider);
      }
      const outcome = failureOutcomeFromCause(response.cause);
      expect(outcome.failureContext).toEqual({ phase: "activate" });
      expect(outcome.additionalErrors).toEqual([{ error: cleanup, role: "cleanup" }]);
    }).pipe(Effect.scoped, Effect.runPromise),
);

const checkpoint = (intent: WorkspaceIntent): WorkspaceReceipt => ({
  ...settled(intent, {
    state: "partial",
    branch: intent.name,
    claim: { cpus: 1, memoryBytes: 256 * 1024 * 1024, enforcement: "per-container" },
  }),
  delivery: "unfinished",
  next: [
    {
      kind: "supersede",
      id: "apps:workspace:start",
      args: { workspace: intent.workspaceId },
      flags: {},
      on: "client",
      reason: "finish-partial",
    },
    {
      kind: "supersede",
      id: "apps:workspace:stop",
      args: { workspace: intent.workspaceId },
      flags: {},
      on: "client",
      reason: "release-held-claim",
    },
    ...recoveryActions(intent),
  ],
});

test.each([
  ["mutation", true],
  ["mutation", false],
  ["status", true],
  ["status", false],
] as const)("a delayed %s uses the latest same-generation claim (held: %s)", (surface, held) =>
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const other = yield* open();
      const { workspaceId } = yield* client.mutate(create, succeed);
      const reportCurrent = (receipt: WorkspaceReceipt) =>
        other.status(workspaceId, () => {
          if (!receipt.workspace) return Effect.die("missing checkpoint workspace");
          const { claim, ...released } = receipt.workspace;
          return Effect.succeed({ workspaceId, workspace: held ? receipt.workspace : released, next: [] });
        });
      const start = yield* client.mutate({ method: "start", workspace: workspaceId }, (intent) => {
        const delayed = checkpoint(intent);
        return surface === "status"
          ? Effect.succeed(delayed)
          : reportCurrent(delayed).pipe(Effect.as(delayed));
      });
      const result =
        surface === "mutation"
          ? start
          : yield* client.status(
              workspaceId,
              () =>
                reportCurrent(start).pipe(
                  Effect.as({
                    workspaceId,
                    ...(start.workspace && { workspace: start.workspace }),
                    pending: {
                      requestId: start.requestId,
                      method: start.method,
                      delivery: "unfinished" as const,
                    },
                    next: start.next,
                  }),
                ),
              start.requestId,
            );
      expect(result.next.map(({ kind, id }) => `${kind}:${id}`)).toEqual(
        held
          ? [
              "supersede:apps:workspace:start",
              "supersede:apps:workspace:stop",
              "inspect:apps:workspace:status",
              "resume:apps:workspace:start",
            ]
          : [
              "supersede:apps:workspace:start",
              "inspect:apps:workspace:status",
              "resume:apps:workspace:start",
            ],
      );
      expect((yield* client.lookup(workspaceId)).info.claim !== undefined).toBe(held);
    }),
  )(),
);
