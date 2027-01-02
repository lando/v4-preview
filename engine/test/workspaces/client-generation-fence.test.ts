import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { WorkspaceAdmissionError, WorkspaceUncertainError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { workspaceClient } from "../../src/workspaces/client.ts";
import type { WorkspaceIntent } from "../../src/workspaces/intent.ts";
import { create, lost, onDisk, settled, succeed } from "./client-fixture.ts";
import { fixture } from "./target-fixture.ts";

test.each(["client stop", "host stop"] as const)(
  "%s at N+1 leaves a missing start unknown and inspect-only",
  (source) =>
    Effect.gen(function* () {
      const peer = yield* fixture();
      yield* Effect.promise(() => mkdir(peer.repository.root));
      const open = workspaceClient(peer.repository.root).pipe(Effect.provide(peer.storeContext));
      const client = yield* open;
      const other = yield* open;
      const run = (intent: WorkspaceIntent) => peer.run(intent);
      const { workspaceId } = yield* client.mutate(create, run);
      yield* client.mutate({ method: "stop", workspace: workspaceId }, run);
      const error = yield* Effect.flip(
        client.mutate({ method: "start", workspace: workspaceId }, (start) =>
          (source === "client stop"
            ? other.mutate({ method: "stop", workspace: workspaceId }, run)
            : run({ ...start, method: "stop", requestId: "host-stop" })
          ).pipe(
            Effect.orDie,
            Effect.tap((stop) =>
              Effect.sync(() => {
                expect(stop.workspace).toMatchObject({ generation: 3, state: "stopped" });
              }),
            ),
            Effect.andThen(lost()),
          ),
        ),
      );
      if (!(error instanceof WorkspaceUncertainError) || !error.context) return yield* Effect.die(error);
      const late = error.context.receipt;
      const reopened = yield* open;
      const read = (query: Omit<Parameters<typeof peer.target.status>[0], "origin">) =>
        peer.target.status({ ...query, origin: peer.origin });
      const status = yield* reopened.status(workspaceId, read, late.requestId);
      const again = yield* open;
      const retry = yield* Effect.flip(again.mutate({ method: "start", requestId: late.requestId }, lost));
      const inspect = [{ kind: "inspect" }];
      expect({ late, status, retry }).toMatchObject({
        late: {
          delivery: "unknown",
          next: source === "client stop" ? inspect : [...inspect, { kind: "resume" }],
        },
        status: { pending: { requestId: late.requestId, delivery: "unknown" }, next: inspect },
        retry: { reason: "response-lost", context: { receipt: { delivery: "unknown", next: inspect } } },
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["generic snapshot", "same request retry", "other refusal"] as const)(
  "N+1 from %s does not disprove the original request's right to resume",
  (proof) =>
    onDisk(({ open }) =>
      Effect.gen(function* () {
        const client = yield* open();
        const other = yield* open();
        const { workspaceId } = yield* client.mutate(create, succeed);
        const error = yield* Effect.flip(
          client.mutate({ method: "start", workspace: workspaceId }, (intent) =>
            Effect.gen(function* () {
              const { workspace } = settled(intent, { state: "partial" });
              const observe = () =>
                Effect.succeed({ workspaceId, ...(workspace && { workspace }), next: [] });
              if (proof === "same request retry") {
                yield* other
                  .mutate({ method: "start", requestId: intent.requestId }, (resent) =>
                    Effect.succeed({ ...settled(resent, { state: "partial" }), delivery: "unfinished" }),
                  )
                  .pipe(Effect.orDie);
              } else if (proof === "other refusal") {
                const refusal = yield* Effect.flip(
                  other.mutate({ method: "stop", workspace: workspaceId }, (stop) =>
                    other.status(workspaceId, observe, intent.requestId).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new WorkspaceAdmissionError({
                            reason: "busy",
                            message: "Stop was refused.",
                            remediation: "Inspect the workspace.",
                            context: { receipt: settled(stop) },
                          }),
                        ),
                      ),
                    ),
                  ),
                ).pipe(Effect.orDie);
                expect(refusal).toMatchObject({ reason: "busy" });
              } else {
                yield* other.status(workspaceId, observe, intent.requestId);
              }
              return yield* lost();
            }),
          ),
        );
        if (!(error instanceof WorkspaceUncertainError) || !error.context) return yield* Effect.die(error);
        const receipt = error.context.receipt;
        expect(receipt.delivery).toBe(proof === "same request retry" ? "unfinished" : "unknown");
        expect(receipt.next.map(({ kind }) => kind)).toEqual(["inspect", "resume"]);
      }),
    )(),
);
