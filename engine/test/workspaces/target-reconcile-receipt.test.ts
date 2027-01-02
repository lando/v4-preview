import { expect, test } from "bun:test";
import { WorkspaceUncertainError } from "@lando/sdk/errors";
import { Deferred, Effect, Fiber } from "effect";
import { fixture } from "./target-fixture.ts";

test.each(["create", "start"] as const)(
  "a revoked offer suppresses resume in the live %s checkpoint receipt but still offers retirement",
  (method) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const activated = yield* Deferred.make<void>();
        const failure = yield* Deferred.make<void>();
        let interrupt = false;
        const h = yield* fixture({
          after: ({ entry }) =>
            entry.step === "activate" && interrupt
              ? Deferred.succeed(activated, undefined).pipe(
                  Effect.andThen(Deferred.await(failure)),
                  Effect.andThen(
                    Effect.fail(
                      new WorkspaceUncertainError({
                        reason: "outcome-unknown",
                        message: "Lost activation acknowledgement.",
                        remediation: "Inspect the workspace.",
                      }),
                    ),
                  ),
                )
              : Effect.void,
        });
        const offer = { label: "project", generation: "first" };
        yield* h.target.publishOffer({
          ...offer,
          repository: h.repository,
          maxWorkspaces: 2,
          maxTransferBytes: 32 * 1024 ** 2,
          requireWorkspaceTrust: false,
          allow: [],
        });
        const scope = { installationId: "peer", projectId: "clone", offer };
        const origin = { origin: "ssh", installationId: scope.installationId } as const;
        const create = { ...h.create("one"), scope };
        const { name, machine, workspaceId } = create;
        const subject = { name, machine, scope, workspaceId };
        if (method === "start") {
          yield* h.run(create, origin);
          yield* h.run({ ...subject, method: "stop", requestId: "stop-one", generation: 1 }, origin);
        }
        interrupt = true;
        const intent =
          method === "create"
            ? create
            : ({ ...subject, method, requestId: "start-one", generation: 2 } as const);
        const attempt = yield* Effect.forkScoped(Effect.result(h.run(intent, origin)));
        yield* Deferred.await(activated);

        yield* h.target.revokeOffer(offer.label);
        yield* Deferred.succeed(failure, undefined);
        const result = yield* Fiber.join(attempt);

        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            reason: "outcome-unknown",
            context: {
              receipt: {
                delivery: "unfinished",
                workspace: { state: "partial", claim: { cpus: 2 } },
              },
            },
          },
        });
        if (result._tag !== "Failure" || result.failure._tag !== "WorkspaceUncertainError") {
          throw new Error("Expected the live checkpoint receipt.");
        }
        expect(result.failure.context?.receipt.next).toMatchObject([
          { kind: "supersede", id: "apps:workspace:stop" },
          { kind: "inspect", id: "apps:workspace:status" },
        ]);
      }).pipe(Effect.scoped),
    ),
);
