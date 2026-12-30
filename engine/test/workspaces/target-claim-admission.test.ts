import { expect, test } from "bun:test";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { WorkspaceAdmissionError, WorkspaceRemoveRefusedError } from "@lando/sdk/errors";
import { Effect, Exit } from "effect";
import type { WorkspaceTargetCapabilities } from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

const budgetUnknown = new WorkspaceAdmissionError({
  reason: "budget-unknown",
  message: "The host budget could not be determined.",
  remediation: "Check the host budget.",
});

const startingTarget = (
  host: Effect.Success<ReturnType<typeof fixture>>,
  options: Pick<WorkspaceTargetCapabilities, "sampleHeadroom"> & { readonly onApproval?: () => void },
) => {
  const unexpected = () => Effect.die(new Error("This start must not dispatch lifecycle work."));
  return makeWorkspaceTarget({
    ...options,
    lifecycle: {
      observe: ({ id }) =>
        Effect.sync(() =>
          host.running.has(id) ? { runtime: "running" } : { runtime: "stopped", drained: true },
        ),
      authorizeStart: () => Effect.sync(() => options.onApproval?.()),
      authorizeUse: unexpected,
      perform: unexpected,
      evidence: unexpected,
      resolveMaintenanceStop: unexpected,
      guardRemoval: unexpected,
    },
  }).pipe(Effect.provide(host.storeContext));
};

test("a start fenced by unfinished removal records invalid-state even when budget sampling fails", () =>
  Effect.gen(function* () {
    const host = yield* fixture({
      before: ({ entry }) =>
        entry.step === "prune"
          ? Effect.fail(
              new WorkspaceRemoveRefusedError({
                reason: "changed",
                message: "The checkout changed before pruning.",
                remediation: "Preserve the checkout.",
              }),
            )
          : Effect.void,
    });
    const create = host.create("one");
    const { workspaceId, name, scope, machine } = create;
    const base = { workspaceId, name, scope, machine };
    yield* host.run(create);
    yield* host.run({ ...base, method: "stop", generation: 1, requestId: "stop-one" });
    const remove = { ...base, method: "remove", generation: 2, requestId: "remove-one" } as const;
    expect(yield* Effect.flip(host.run(remove))).toMatchObject({
      reason: "changed",
      context: { receipt: { delivery: "unfinished", completed: ["destroy"] } },
    });
    const target = yield* startingTarget(host, { sampleHeadroom: Effect.fail(budgetUnknown) });
    const intent = { ...base, method: "start", generation: 3, requestId: "start-one" } as const;
    const refusal = yield* Effect.flip(
      target.mutate({ origin: host.origin, intent, digest: intentDigest(intent) }),
    );
    expect(refusal).toMatchObject({
      _tag: "WorkspaceRequestError",
      reason: "invalid-state",
      context: { receipt: { delivery: "settled", workspace: { state: "partial", generation: 3 } } },
    });
    expect(yield* Effect.flip(host.run(intent))).toEqual(refusal);
    expect(yield* host.target.status({ ...remove, origin: host.origin })).toMatchObject({
      pending: { requestId: remove.requestId, delivery: "unfinished", completed: ["destroy"] },
    });
  }).pipe(Effect.scoped, Effect.runPromise));

test("a stale start records and replays the newer generation even when budget sampling fails", () =>
  Effect.gen(function* () {
    const host = yield* fixture();
    const create = host.create("one");
    const { workspaceId, name, scope, machine } = create;
    const base = { workspaceId, name, scope, machine };
    yield* host.run(create);
    yield* host.run({ ...base, method: "stop", generation: 1, requestId: "stop-one" });
    const target = yield* startingTarget(host, { sampleHeadroom: Effect.fail(budgetUnknown) });
    const intent = { ...base, method: "start", generation: 1, requestId: "stale-start" } as const;

    const result = yield* Effect.exit(
      target.mutate({ origin: host.origin, intent, digest: intentDigest(intent) }),
    );

    if (Exit.isSuccess(result)) throw new Error("Expected the stale start to fail.");
    const refusal = failureOutcomeFromCause(result.cause);
    expect(refusal.error).toMatchObject({
      _tag: "WorkspaceRequestError",
      reason: "stale",
      context: { receipt: { delivery: "settled", workspace: { state: "stopped", generation: 2 } } },
    });
    expect(refusal.additionalErrors).toEqual([]);
    expect(refusal.error).toEqual(yield* Effect.flip(host.run(intent)));
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["preflight", "sampler receipt", "locked", "after approval stops the runtime"] as const)(
  "start with unknown budget at %s only refuses a new claim",
  (phase) =>
    Effect.gen(function* () {
      const host = yield* fixture();
      const create = host.create("one");
      const { workspaceId, name, scope, machine } = create;
      const created = yield* host.run(create);
      const samplingError =
        phase === "sampler receipt"
          ? new WorkspaceAdmissionError({
              reason: budgetUnknown.reason,
              message: budgetUnknown.message,
              remediation: budgetUnknown.remediation,
              context: { receipt: created },
            })
          : budgetUnknown;
      let approved = false;
      const target = yield* startingTarget(host, {
        sampleHeadroom: Effect.suspend(() =>
          phase === "locked" && !approved
            ? Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 })
            : Effect.fail(samplingError),
        ),
        onApproval: () => {
          approved = true;
          if (phase === "after approval stops the runtime") host.running.delete(workspaceId);
        },
      });
      const intent = {
        workspaceId,
        name,
        scope,
        machine,
        method: "start",
        generation: 1,
        requestId: "refresh",
      } as const;

      const result = yield* Effect.result(
        target.mutate({ origin: host.origin, intent, digest: intentDigest(intent) }),
      );

      if (phase === "after approval stops the runtime") {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "WorkspaceAdmissionError",
            reason: "budget-unknown",
            context: { receipt: { delivery: "settled", workspace: { state: "stopped", generation: 1 } } },
          },
        });
      } else {
        expect(result).toMatchObject({
          _tag: "Success",
          success: {
            requestId: intent.requestId,
            method: "start",
            delivery: "settled",
            workspace: { state: "running", generation: 2 },
          },
        });
        if (result._tag !== "Success") return yield* result.failure;
        expect(yield* host.run(intent)).toEqual(result.success);
      }
    }).pipe(Effect.scoped, Effect.runPromise),
);
