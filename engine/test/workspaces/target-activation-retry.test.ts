import { expect, test } from "bun:test";
import { Cause, Effect, Exit } from "effect";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { fixture } from "./target-fixture.ts";

test.each(["create", "start"] as const)(
  "only an explicit retry reactivates an interrupted %s request",
  (method) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let interruptedRequest: string | undefined;
          let activations = 0;
          const h = yield* fixture({
            before: ({ entry, intent }) =>
              Effect.suspend(() => {
                if (entry.step !== "activate" || intent.requestId !== interruptedRequest) return Effect.void;
                activations += 1;
                return activations === 1 ? Effect.interrupt : Effect.void;
              }),
            evidence: ({ entry }) =>
              entry.step === "activate"
                ? Effect.succeed({ outcome: "incomplete", step: "activate" })
                : undefined,
          });
          const create = h.create("one");
          const { workspaceId, scope, name, machine } = create;
          const base = { workspaceId, scope, name, machine };
          if (method === "start") {
            yield* h.run(create);
            yield* h.run({ ...base, method: "stop", requestId: "stop-one", generation: 1 });
          }
          const intent =
            method === "create"
              ? create
              : ({ ...base, method: "start", requestId: "start-one", generation: 2 } as const);
          interruptedRequest = intent.requestId;
          const delivery = { origin: h.origin, intent, digest: intentDigest(intent) };
          const first = yield* Effect.exit(h.target.mutate(delivery));
          expect(Exit.isFailure(first) && Cause.hasInterrupts(first.cause)).toBe(true);

          expect(yield* Effect.result(h.target.mutate(delivery))).toMatchObject({
            _tag: "Failure",
            failure: {
              _tag: "WorkspaceUncertainError",
              reason: "outcome-unknown",
              context: { receipt: { delivery: "unfinished", requestId: intent.requestId } },
            },
          });
          expect(activations).toBe(1);
          expect(yield* h.target.mutate({ ...delivery, resume: true })).toMatchObject({
            requestId: intent.requestId,
            delivery: "settled",
            workspace: { state: "running", generation: method === "create" ? 1 : 3 },
          });
          expect(activations).toBe(2);
        }),
      ),
    ),
);
