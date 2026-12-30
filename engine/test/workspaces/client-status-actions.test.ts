import { expect, test } from "bun:test";
import { Effect } from "effect";
import { builder, create, lost, onDisk } from "./client-fixture.ts";

test(
  "an explicit inspection action restricts an unknown request without establishing permanent revocation",
  onDisk(({ open }) =>
    Effect.gen(function* () {
      const client = yield* open();
      yield* client.bind(builder);
      const failure = yield* Effect.flip(client.mutate({ ...create, machine: builder.alias }, lost));
      if (failure._tag !== "WorkspaceUncertainError" || !failure.context) return yield* Effect.die(failure);
      const { workspaceId, requestId } = failure.context.receipt;
      const pending = { requestId, method: "create", delivery: "unknown" } as const;
      const inspectOnly = yield* client.status(
        workspaceId,
        () =>
          Effect.succeed({
            workspaceId,
            pending,
            next: [
              {
                kind: "inspect",
                id: "apps:workspace:status",
                args: { workspace: workspaceId },
                flags: {},
                on: "client",
                reason: "learn-outcome",
              },
            ],
          }),
        requestId,
      );
      expect(inspectOnly.next.map(({ kind }) => kind)).toEqual(["inspect"]);

      const reopened = yield* open();
      const missing = yield* reopened.status(
        workspaceId,
        () => Effect.succeed({ workspaceId, pending, next: [] }),
        requestId,
      );
      expect(missing.next.map(({ kind }) => kind)).toEqual(["inspect", "resume"]);
      expect(missing.next[1]?.flags).toEqual({ request: requestId });
    }),
  ),
);
