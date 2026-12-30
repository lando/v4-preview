import { expect, test } from "bun:test";
import { WorkspaceNotStartedError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { type WorkspaceIntent, intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

test.each(["create", "start"] as const)(
  "a target missing capabilities does not offer resume for a revoked %s checkpoint",
  (method) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const h = yield* fixture({
            after: ({ entry, intent }) =>
              entry.step === "activate" && intent.method === method
                ? Effect.fail(
                    new WorkspaceNotStartedError({
                      reason: "start-failed",
                      message: "Activation failed.",
                      remediation: "Inspect startup diagnostics.",
                    }),
                  )
                : Effect.void,
          });
          const offer = { label: "test-offer", generation: "first" };
          const scope = { installationId: "client-1", projectId: "clone-1", offer };
          const origin = { origin: "ssh", installationId: scope.installationId } as const;
          const create = { ...h.create("one"), scope };
          yield* h.target.publishOffer({
            ...offer,
            repository: h.repository,
            maxWorkspaces: 1,
            maxTransferBytes: create.maxTransferBytes,
            requireWorkspaceTrust: false,
            allow: [],
          });
          const { workspaceId, name, machine } = create;
          const operation = { workspaceId, name, scope, machine };
          const intent: WorkspaceIntent =
            method === "create" ? create : { ...operation, method, requestId: "start-one", generation: 2 };
          if (method === "start") {
            yield* h.run(create, origin);
            yield* h.run(
              { ...operation, method: "stop", requestId: "stop-before-start", generation: 1 },
              origin,
            );
          }
          expect(yield* Effect.flip(h.run(intent, origin))).toMatchObject({
            reason: "start-failed",
            context: { receipt: { delivery: "unfinished" } },
          });
          const degraded = yield* makeWorkspaceTarget({}).pipe(Effect.provide(h.storeContext));
          const retry = Effect.flip(
            degraded.mutate({ origin, intent, digest: intentDigest(intent), resume: true }),
          );
          expect(yield* retry).toMatchObject({
            _tag: "WorkspaceUnavailableError",
            context: { receipt: { delivery: "unfinished", next: [{ kind: "inspect" }, { kind: "resume" }] } },
          });

          yield* h.target.revokeOffer(offer.label);
          const denied = yield* retry;
          expect(denied).toMatchObject({
            _tag: "WorkspaceMachineError",
            denial: "revoked",
            context: { receipt: { requestId: intent.requestId, delivery: "unfinished" } },
          });
          if (denied._tag !== "WorkspaceMachineError") return yield* denied;
          const actions = denied.context?.receipt.next.map(({ kind }) => kind);
          expect(actions).toContain("inspect");
          expect(actions).not.toContain("resume");
          expect(denied.context?.receipt.workspace).toBeUndefined();
        }),
      ),
    ),
);
