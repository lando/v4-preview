import { expect, test } from "bun:test";
import { WorkspaceNotStartedError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { create, lost, onDisk, settled, succeed, unexpected } from "./client-fixture.ts";

test(
  "a snapshot-less settled success proves admission across reopen without rewriting the snapshot",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const { workspaceId } = yield* client.mutate(create, succeed);
      yield* client.mutate({ method: "stop", workspace: workspaceId }, (intent) => {
        const { workspace, ...receipt } = settled(intent);
        return Effect.succeed(receipt);
      });
      const reopened = yield* open();
      expect((yield* reopened.lookup(workspaceId)).info).toMatchObject({ generation: 1, state: "running" });
      const late = yield* Effect.flip(reopened.mutate({ method: "start", workspace: workspaceId }, lost));
      expect(late).toMatchObject({
        context: { receipt: { delivery: "unknown", next: [{ kind: "inspect" }] } },
      });
    }),
  ),
);

test(
  "a snapshot-less settled create failure with no completed steps retains its admitted name",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const failed = yield* Effect.flip(
        client.mutate(create, (intent) => {
          const { workspace, ...receipt } = settled(intent);
          return new WorkspaceNotStartedError({
            reason: "start-failed",
            message: "Activation failed.",
            remediation: "Inspect the workspace.",
            context: { receipt: { ...receipt, completed: [] } },
          });
        }),
      );
      expect(failed).toMatchObject({ reason: "start-failed", context: { receipt: { delivery: "settled" } } });
      const reopened = yield* open();
      expect(yield* Effect.flip(reopened.mutate(create, unexpected))).toMatchObject({
        reason: "name-in-use",
      });
    }),
  ),
);

test(
  "a delayed in-flight status cannot displace a partial checkpoint learned while status was in flight",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      const observer = yield* open();
      const { workspaceId } = yield* client.mutate(create, succeed);
      const start = yield* Effect.flip(client.mutate({ method: "start", workspace: workspaceId }, lost));
      expect(start).toMatchObject({ reason: "response-lost" });
      const request = (yield* observer.list)[0]?.pendingRequests[0];
      if (!request) return yield* Effect.die("missing start");
      const late = yield* client.status(workspaceId, () =>
        observer
          .mutate({ method: "start", requestId: request.requestId }, (intent) =>
            Effect.succeed({ ...settled(intent, { state: "partial" }), delivery: "unfinished" }),
          )
          .pipe(
            Effect.orDie,
            Effect.flatMap(({ workspace }) =>
              workspace
                ? Effect.succeed({
                    workspaceId,
                    workspace: { ...workspace, state: "starting" as const },
                    pending: { ...request, delivery: "unfinished" as const },
                    next: [],
                  })
                : Effect.die("missing checkpoint snapshot"),
            ),
          ),
      );
      expect(late.workspace?.state).toBe("partial");
      expect((yield* observer.lookup(workspaceId)).info.state).toBe("partial");
    }),
  ),
);
