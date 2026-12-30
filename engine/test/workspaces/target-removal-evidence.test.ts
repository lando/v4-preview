import { expect, test } from "bun:test";
import { failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import { ProviderInternalError, StateStoreError, WorkspaceRemoveRefusedError } from "@lando/sdk/errors";
import { Cause, Effect, Exit } from "effect";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { receiptFromOwnerCause } from "../../src/workspaces/owner-failure.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { commit, fixture } from "./target-fixture.ts";

test.each([
  "defect",
  "interrupt",
  "finalizer defect",
  "storage failure",
  "dirty with storage failure",
  "dirty with interruption",
] as const)("%s during guarded destroy leaves the refusal primary and removal unfinished", (mode) =>
  Effect.gen(function* () {
    const host = yield* fixture();
    const create = host.create("one");
    const { machine, name, scope, workspaceId } = create;
    const workspace = { machine, name, scope, workspaceId };
    yield* host.run(create);
    yield* host.run({ ...workspace, method: "stop", requestId: "stop-one", generation: 1 });

    const dirty = mode === "dirty with storage failure" || mode === "dirty with interruption";
    const storageFailed = mode === "dirty with storage failure" || mode === "storage failure";
    const interrupted = mode === "interrupt" || mode === "dirty with interruption";
    const refusal = new WorkspaceRemoveRefusedError({
      reason: dirty ? "dirty" : "changed",
      message: dirty ? "The checkout has tracked edits." : "The checkout changed before removal.",
      remediation: "Preserve the checkout.",
    });
    const cleanup = new ProviderInternalError({
      providerId: "test",
      operation: "destroy",
      message: "Destroy cleanup did not complete.",
      remediation: "Inspect the provider.",
    });
    const defect = new Error("Destroy evidence could not be read.");
    const storage = new StateStoreError({
      reason: "io",
      operation: "read-destroy-evidence",
      remediation: "Check workspace storage.",
    });
    const refusalCause = mergeFailure(Cause.fail(refusal), Cause.fail(cleanup), "cleanup");
    const failure =
      mode === "dirty with storage failure"
        ? mergeFailure(refusalCause, Cause.fail(storage), "rollback")
        : mode === "dirty with interruption"
          ? mergeFailure(refusalCause, Cause.interrupt(7), "peer")
          : refusalCause;
    const proof = { outcome: "not-applied" } as const;
    const evidence =
      mode === "defect"
        ? Effect.die(defect)
        : mode === "interrupt"
          ? Effect.interrupt
          : mode === "storage failure"
            ? Effect.fail(storage)
            : Effect.addFinalizer(() => Effect.die(defect)).pipe(Effect.as(proof));
    const unexpected = () => Effect.die(new Error("Unexpected work during guarded removal."));
    const target = yield* makeWorkspaceTarget({
      lifecycle: {
        perform: ({ entry }) => (entry.step === "destroy" ? Effect.failCause(failure) : unexpected()),
        evidence: () => evidence,
        observe: () => Effect.succeed({ runtime: "stopped", drained: true }),
        guardRemoval: () => Effect.succeed({ _tag: "Inspected", inspectionDigest: "b".repeat(64) }),
        authorizeStart: unexpected,
        authorizeUse: unexpected,
        resolveMaintenanceStop: unexpected,
      },
      git: {
        repository: () => Effect.succeed(host.repository),
        head: () => Effect.succeed(commit),
        perform: unexpected,
        evidence: unexpected,
        probeSource: unexpected,
        quarantine: unexpected,
      },
    }).pipe(Effect.provide(host.storeContext));
    const intent = { ...workspace, method: "remove", requestId: "remove-one", generation: 2 } as const;

    const result = yield* Effect.exit(
      target.mutate({ origin: host.origin, intent, digest: intentDigest(intent) }),
    );
    if (Exit.isSuccess(result)) throw new Error("Expected guarded removal to fail.");
    const outcome = failureOutcomeFromCause(result.cause);
    const receipt = receiptFromOwnerCause(result.cause);
    if (!(outcome.error instanceof WorkspaceRemoveRefusedError))
      throw new Error("Expected the original removal diagnostic.");
    expect(outcome.error.reason).toBe(refusal.reason);
    expect(outcome.error.message).toBe(refusal.message);
    expect(outcome.error.context?.receipt).toEqual(receipt);
    expect(receipt).toMatchObject({
      requestId: intent.requestId,
      delivery: "unfinished",
      completed: [],
      ...(storageFailed ? { next: [{ kind: "inspect" }] } : { workspace: { state: "partial" } }),
    });
    expect(outcome.additionalErrors).toEqual([
      { role: "cleanup", error: cleanup },
      ...(interrupted
        ? []
        : [
            {
              role: dirty ? ("rollback" as const) : ("peer" as const),
              error: storageFailed ? storage : defect,
            },
          ]),
    ]);
    expect(Cause.hasInterrupts(result.cause)).toBe(interrupted);
    const status = yield* target.status({
      origin: host.origin,
      scope,
      workspaceId,
      requestId: intent.requestId,
    });
    expect(status.pending).toMatchObject({ delivery: "unfinished", completed: [] });
    expect(status.workspace?.state).toBe(storageFailed ? "removing" : "partial");
  }).pipe(Effect.scoped, Effect.runPromise),
);
