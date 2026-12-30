import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  FailureRoleAnnotation,
  annotateFailureRole,
  failureOutcomeFromCause,
  mergeFailure,
  primaryFailureReason,
} from "@lando/sdk/command-result";
import {
  HostApprovalRequiredError,
  ProviderInternalError,
  ProviderUnavailableError,
  ServiceNotReadyError,
  StateStoreError,
  WorkspaceRemoveRefusedError,
  WorkspaceUnavailableError,
} from "@lando/sdk/errors";
import { Cause, Context, Effect, Exit } from "effect";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { receiptFromOwnerCause } from "../../src/workspaces/owner-failure.ts";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

test("an owner failure with unproved completion stays unfinished and cannot rerun the step", () =>
  Effect.gen(function* () {
    const diagnostic = new ServiceNotReadyError({
      app: "unproved",
      service: "app",
      providerId: "test",
      reason: "healthcheck-timeout",
      message: "The service did not become ready before the healthcheck deadline.",
      remediation: "Inspect the app's healthcheck.",
    });
    let activations = 0;
    const h = yield* fixture({
      uncertainEvidenceFor: "activate",
      after: ({ entry }) =>
        entry.step === "activate"
          ? Effect.sync(() => {
              activations += 1;
            }).pipe(Effect.andThen(Effect.fail(diagnostic)))
          : Effect.void,
    });
    const intent = h.create("unproved");
    const live = yield* Effect.exit(h.run(intent));
    if (Exit.isSuccess(live)) throw new Error("Expected activation to fail.");
    expect(failureOutcomeFromCause(live.cause).error).toBe(diagnostic);
    expect(receiptFromOwnerCause(live.cause)).toMatchObject({
      delivery: "unfinished",
      workspace: { state: "partial" },
    });
    expect(yield* Effect.flip(h.run(intent))).toMatchObject({
      _tag: "WorkspaceUncertainError",
      context: { receipt: { delivery: "unfinished" } },
    });
    expect(activations).toBe(1);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a failed final observation preserves the owner cause and resumes without repeating activation", () =>
  Effect.gen(function* () {
    const diagnostic = new ProviderUnavailableError({
      providerId: "test",
      operation: "observe",
      message: "The runtime became unavailable after activation.",
      remediation: "Restore the runtime before resuming.",
    });
    const cleanup = new ProviderInternalError({
      providerId: "test",
      operation: "close-observer",
      message: "Closing the runtime observation failed.",
      remediation: "Check the runtime connection.",
    });
    let unreachable = false;
    let activations = 0;
    const h = yield* fixture({
      after: ({ entry }) =>
        Effect.sync(() => {
          if (entry.step !== "activate") return;
          activations += 1;
          unreachable = true;
        }),
      observe: () =>
        unreachable
          ? Effect.failCause(mergeFailure(Cause.fail(diagnostic), Cause.fail(cleanup), "cleanup"))
          : undefined,
    });
    const intent = h.create("interrupted-observation");
    const live = yield* Effect.exit(h.run(intent));
    if (Exit.isSuccess(live)) throw new Error("Expected the final observation to fail.");
    const outcome = failureOutcomeFromCause(live.cause);
    expect(outcome.error).toBe(diagnostic);
    expect(outcome.additionalErrors).toEqual([{ role: "cleanup", error: cleanup }]);
    expect(receiptFromOwnerCause(live.cause)).toMatchObject({
      requestId: intent.requestId,
      delivery: "unfinished",
      completed: ["worktree", "clear-staging", "activate"],
      workspace: { state: "partial", claim: { cpus: 2 } },
    });

    const reader = yield* makeWorkspaceTarget({}).pipe(Effect.provide(h.storeContext));
    const status = yield* reader.status({ ...intent, origin: h.origin });
    expect(status.pending).toMatchObject({
      delivery: "unfinished",
      completed: ["worktree", "clear-staging", "activate"],
    });
    unreachable = false;
    expect(yield* h.run(intent)).toMatchObject({ delivery: "settled", workspace: { state: "running" } });
    expect(activations).toBe(1);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a host approval refusal before removal admission is replayable without the guard", () =>
  Effect.gen(function* () {
    const approval = new HostApprovalRequiredError({
      appRoot: "/private/approval-app",
      message: "Approval is required before guarding removal.",
      remediation: "Review the app's request on the host.",
      items: [
        { kind: "event-command", file: ".lando.yml", path: [], detail: ["private approval item text"] },
      ],
    });
    const h = yield* fixture({ guards: () => Effect.fail(approval) });
    const create = h.create("approval");
    const { workspaceId, name, scope, machine } = create;
    const base = { workspaceId, name, scope, machine };
    yield* h.run(create);
    yield* h.run({ ...base, method: "stop", requestId: "stop-approval", generation: 1 });
    const remove = { ...base, method: "remove", requestId: "remove-approval", generation: 2 } as const;
    const live = yield* Effect.exit(h.run(remove));
    if (Exit.isSuccess(live)) throw new Error("Expected the preflight guard to fail.");
    expect(failureOutcomeFromCause(live.cause).error).toBe(approval);
    const receipt = receiptFromOwnerCause(live.cause);
    expect(receipt).toMatchObject({ delivery: "settled", workspace: { generation: 2, state: "stopped" } });
    const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(h.storeContext));
    expect(yield* Effect.promise(() => readFile(bucket.path, "utf8"))).not.toContain("private approval item");
    const reopened = yield* makeWorkspaceTarget({}).pipe(Effect.provide(h.storeContext));
    const replay = yield* Effect.flip(
      reopened.mutate({ origin: h.origin, intent: remove, digest: intentDigest(remove) }),
    );
    expect(replay).toMatchObject({ _tag: "HostApprovalRequiredError", reason: "approval-required" });
    expect(replay).not.toHaveProperty("items");
    expect(h.deleted.has(workspaceId)).toBe(false);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["interrupted cleanup", "cleanup only", "interrupted refusal", "failed store"] as const)(
  "a removal preflight with %s does not settle and can retry the same request",
  (mode) =>
    Effect.gen(function* () {
      const refusal = new WorkspaceRemoveRefusedError({
        reason: "dirty",
        message: "The checkout contains local edits.",
        remediation: "Preserve the edits before removal.",
      });
      const store = new StateStoreError({
        reason: "io",
        operation: "guard",
        remediation: "Retry the check.",
      });
      const cause = (() => {
        switch (mode) {
          case "interrupted cleanup":
            return mergeFailure(Cause.interrupt(7), Cause.fail(refusal), "cleanup");
          case "cleanup only":
            return annotateFailureRole(Cause.fail(refusal), "cleanup");
          case "interrupted refusal":
            return mergeFailure(Cause.fail(refusal), Cause.interrupt(7), "peer");
          case "failed store":
            return mergeFailure(Cause.fail(refusal), Cause.fail(store), "cleanup");
          default:
            return mode satisfies never;
        }
      })();
      let refused = true;
      const h = yield* fixture({
        guards: () =>
          refused
            ? Effect.failCause(cause)
            : Effect.succeed({ _tag: "Inspected", inspectionDigest: "b".repeat(64) }),
      });
      const create = h.create("one");
      const { workspaceId, name, scope, machine } = create;
      const base = { workspaceId, name, scope, machine };
      yield* h.run(create);
      yield* h.run({ ...base, method: "stop", requestId: "stop-one", generation: 1 });
      const intent = { ...base, method: "remove", requestId: "remove-one", generation: 2 } as const;

      const failed = yield* Effect.exit(h.run(intent));
      if (Exit.isSuccess(failed)) throw new Error("Expected removal preflight to fail.");
      const outcome = failureOutcomeFromCause(failed.cause);
      expect(outcome.error).toBe(refusal);
      expect(outcome.additionalErrors).toEqual(
        mode === "failed store" ? [{ role: "cleanup", error: store }] : [],
      );
      expect(Cause.hasInterrupts(failed.cause)).toBe(
        mode === "interrupted cleanup" || mode === "interrupted refusal",
      );
      const primary = primaryFailureReason(failed.cause);
      expect(primary && Context.getOrUndefined(Cause.reasonAnnotations(primary), FailureRoleAnnotation)).toBe(
        mode === "interrupted cleanup" || mode === "cleanup only" ? "cleanup" : undefined,
      );
      const status = yield* h.target.status({ ...intent, origin: h.origin });
      expect(status.workspace).toMatchObject({ state: "stopped", generation: 2 });
      expect(status.pending).toEqual({ requestId: intent.requestId, method: "remove", delivery: "unknown" });

      refused = false;
      expect(yield* h.run(intent)).toMatchObject({
        requestId: intent.requestId,
        delivery: "settled",
        completed: ["destroy", "prune", "clear-staging"],
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("interrupted headroom sampling is not rewritten as an unavailable start", () =>
  Effect.gen(function* () {
    const h = yield* fixture();
    const create = h.create("one");
    const { workspaceId, scope, machine, name } = create;
    const workspace = { workspaceId, scope, machine, name };
    yield* h.run(create);
    yield* h.run({ ...workspace, method: "stop", requestId: "stop-one", generation: 1 });
    const unavailable = new WorkspaceUnavailableError({
      reason: "prerequisite-missing",
      message: "The host sampler became unavailable during cleanup.",
      remediation: "Check the host sampler.",
    });
    const unexpected = () => Effect.die(new Error("Unexpected operation after headroom sampling failed."));
    const target = yield* makeWorkspaceTarget({
      lifecycle: {
        observe: () => Effect.succeed({ runtime: "stopped", drained: true }),
        perform: unexpected,
        evidence: unexpected,
        authorizeStart: unexpected,
        authorizeUse: unexpected,
        resolveMaintenanceStop: unexpected,
        guardRemoval: unexpected,
      },
      sampleHeadroom: Effect.failCause(mergeFailure(Cause.interrupt(7), Cause.fail(unavailable), "cleanup")),
    }).pipe(Effect.provide(h.storeContext));
    const intent = { ...workspace, method: "start", requestId: "start-one", generation: 2 } as const;
    const failed = yield* Effect.exit(
      target.mutate({ intent, digest: intentDigest(intent), origin: h.origin }),
    );
    if (Exit.isSuccess(failed)) throw new Error("Expected headroom sampling to be interrupted.");
    expect(Cause.hasInterrupts(failed.cause)).toBe(true);
    expect(failureOutcomeFromCause(failed.cause).error).toBe(unavailable);
    expect(yield* h.run(intent)).toMatchObject({
      requestId: intent.requestId,
      delivery: "settled",
      workspace: { state: "running", generation: 3 },
    });
  }).pipe(Effect.scoped, Effect.runPromise));
