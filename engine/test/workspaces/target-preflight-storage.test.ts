import { expect, test } from "bun:test";
import { mkdir, readFile, realpath, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import {
  FailureRoleAnnotation,
  annotateFailureRole,
  failureOutcomeFromCause,
  mergeFailure,
  primaryFailureReason,
} from "@lando/sdk/command-result";
import { HostApprovalRequiredError, ProviderInternalError, StateStoreError } from "@lando/sdk/errors";
import { ADVISORY_LOCK_SUFFIX } from "@lando/state-store/lock";
import { Cause, Context, Effect, Exit } from "effect";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { fixture } from "./target-fixture.ts";

test.each([
  "resumed refusal",
  "resumed admission",
  "resumed reconciliation",
  "first refusal",
  "first guard failure",
  "first cleanup-only failure",
] as const)("%s keeps known progress and diagnostics after preflight fails", (mode) =>
  Effect.gen(function* () {
    const cleanupOnly = mode === "first cleanup-only failure";
    const direct = cleanupOnly || mode === "first guard failure";
    const first = direct || mode === "first refusal";
    const approval = new HostApprovalRequiredError({
      appRoot: "/private/approval-app",
      message: "Approval is required before guarding removal.",
      remediation: "Review the request on the host.",
      items: [{ kind: "event-command", file: ".lando.yml", path: [], detail: ["private approval item"] }],
    });
    const cleanup = new ProviderInternalError({
      providerId: "test",
      operation: "guard",
      message: "Closing the guard failed.",
      remediation: "Inspect the provider.",
    });
    const interrupted = new StateStoreError({
      operation: "prune",
      reason: "io",
      remediation: "Inspect storage.",
    });
    const guardStorage = new StateStoreError({
      operation: "guard",
      reason: "io",
      remediation: "Inspect storage.",
    });
    const guardFailure = mergeFailure(Cause.fail(approval), Cause.fail(cleanup), "cleanup");
    let blockLock: Effect.Effect<void> | undefined;
    const host = yield* fixture({
      before: ({ entry }) => (entry.step === "prune" ? Effect.fail(interrupted) : Effect.void),
      guards: () =>
        Effect.gen(function* () {
          if (blockLock !== undefined) {
            yield* blockLock;
            if (cleanupOnly)
              return yield* Effect.failCause(annotateFailureRole(Cause.fail(approval), "cleanup"));
            if (mode === "first guard failure")
              return yield* Effect.failCause(
                mergeFailure(guardFailure, Cause.fail(guardStorage), "rollback"),
              );
            if (mode !== "resumed admission") return yield* Effect.failCause(guardFailure);
          }
          return { _tag: "Inspected", inspectionDigest: "b".repeat(64) };
        }),
    });
    const create = host.create("one");
    yield* host.run(create);
    const { workspaceId, name, scope, machine } = create;
    const subject = { workspaceId, name, scope, machine };
    const intent = { ...subject, requestId: "remove-one", method: "remove", generation: 2 } as const;
    yield* host.run({ ...subject, requestId: "stop-one", method: "stop", generation: 1 });
    if (!first) expect(yield* Effect.flip(host.run(intent))).toBe(interrupted);

    const ledger = join(yield* Effect.promise(() => realpath(host.root)), "workspaces", "target.json");
    const lock = `${ledger}${ADVISORY_LOCK_SUFFIX}`;
    const obstructLock = Effect.promise(async () => {
      // Windows retains the idle sentinel after the previous operation.
      await rm(lock, { force: true });
      await mkdir(lock);
    });
    if (mode === "resumed reconciliation") yield* obstructLock;
    else blockLock = direct ? Effect.void : obstructLock;
    const result = yield* Effect.exit(
      host.target.mutate({ origin: host.origin, intent, digest: intentDigest(intent), resume: !first }),
    );
    const persisted = yield* Effect.promise(() => readFile(ledger, "utf8"));
    expect(persisted).not.toContain(approval.message);
    if (!direct) yield* Effect.promise(() => rmdir(lock));
    if (Exit.isSuccess(result)) throw new Error("Expected removal preflight to fail.");
    const outcome = failureOutcomeFromCause(result.cause);
    if (mode === "resumed admission" || mode === "resumed reconciliation") {
      expect(outcome.error).toBeInstanceOf(StateStoreError);
      expect(outcome.error).toMatchObject({ operation: "mutate", path: lock });
      expect(outcome.additionalErrors).toEqual([]);
    } else if (cleanupOnly) {
      expect(outcome.error).toBe(approval);
      expect(outcome.additionalErrors).toEqual([]);
      const reason = primaryFailureReason(result.cause);
      expect(reason && Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation)).toBe(
        "cleanup",
      );
    } else {
      expect(outcome.error).toBe(approval);
      expect(outcome.additionalErrors).toEqual([
        { role: "cleanup", error: cleanup },
        mode === "first guard failure"
          ? { role: "rollback", error: guardStorage }
          : {
              role: "cleanup",
              error: expect.objectContaining({ _tag: "StateStoreError", operation: "mutate", path: lock }),
            },
      ]);
    }
    const status = yield* host.target.status({ ...intent, origin: host.origin });
    if (first) {
      expect(outcome.workspaceReceipt).toEqual({
        requestId: intent.requestId,
        workspaceId,
        method: "remove",
        machine,
        delivery: "unknown",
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
      });
      expect(status.pending).toMatchObject({ delivery: "unknown" });
    } else {
      expect(outcome.workspaceReceipt).toMatchObject({
        requestId: intent.requestId,
        delivery: "unfinished",
        completed: ["destroy"],
        next: [{ kind: "inspect" }],
      });
      expect(outcome.workspaceReceipt?.workspace).toBeUndefined();
      expect(status.pending).toMatchObject({ delivery: "unfinished", completed: ["destroy"] });
    }
  }).pipe(Effect.scoped, Effect.runPromise),
);
