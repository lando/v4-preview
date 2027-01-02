import { expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  FailureRoleAnnotation,
  annotateFailureRole,
  annotateWorkspaceReceipt,
  failureOutcomeFromCause,
  mergeFailure,
  primaryFailureReason,
} from "@lando/sdk/command-result";
import {
  ProviderInternalError,
  StateStoreError,
  WorkspaceRemoveRefusedError,
  WorkspaceUncertainError,
} from "@lando/sdk/errors";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { ADVISORY_LOCK_SUFFIX } from "@lando/state-store/lock";
import { Cause, Context, Effect, Exit } from "effect";
import { fixture } from "./target-fixture.ts";

test.each([
  ["typed", "writable"],
  ["annotated", "writable"],
  ["typed", "blocked"],
  ["annotated", "blocked"],
  ["typed", "mixed"],
  ["annotated", "mixed"],
  ["typed", "cleanup-only"],
  ["annotated", "cleanup-only"],
  ["typed", "unrecordable"],
  ["annotated", "unrecordable"],
] as const)("%s guard receipt cannot replace the controller verdict (%s failure)", (source, mode) =>
  Effect.gen(function* () {
    const cleanup = new ProviderInternalError({
      providerId: "test",
      operation: "guard",
      message: "Closing the guard failed.",
      remediation: "Inspect the provider.",
    });
    const store = new StateStoreError({ reason: "io", operation: "guard", remediation: "Inspect storage." });
    let guardFailure:
      | Effect.Effect<
          never,
          WorkspaceRemoveRefusedError | WorkspaceUncertainError | ProviderInternalError | StateStoreError
        >
      | undefined;
    const host = yield* fixture({
      guards: () => guardFailure ?? Effect.succeed({ _tag: "Inspected", inspectionDigest: "b".repeat(64) }),
    });
    const create = host.create("one");
    const { machine, name, scope, workspaceId } = create;
    const base = { machine, name, scope, workspaceId };
    yield* host.run(create);
    yield* host.run({ ...base, method: "stop", generation: 1, requestId: "stop-one" });
    const intent = { ...base, method: "remove", generation: 2, requestId: "remove-one" } as const;
    const fake: WorkspaceReceipt = {
      machine,
      workspaceId,
      requestId: intent.requestId,
      method: "remove",
      delivery: "settled",
      completed: ["destroy"],
      next: [],
    };
    const props = {
      message: "Private guard path: /private/checkout/draft",
      remediation: "Save the draft.",
      ...(source === "typed" ? { context: { receipt: fake } } : {}),
    };
    const refusal =
      mode === "unrecordable"
        ? new WorkspaceUncertainError({ ...props, reason: "timeout" })
        : new WorkspaceRemoveRefusedError({ ...props, reason: "dirty" });
    const primary = Cause.fail(refusal);
    const failure =
      mode === "cleanup-only"
        ? annotateFailureRole(primary, "cleanup")
        : mergeFailure(primary, Cause.fail(mode === "mixed" ? store : cleanup), "cleanup");
    const lock = join(host.root, "workspaces", `target.json${ADVISORY_LOCK_SUFFIX}`);
    const obstruct =
      mode === "blocked"
        ? Effect.promise(async () => {
            await rm(lock, { force: true });
            await mkdir(lock);
          })
        : Effect.void;
    guardFailure = obstruct.pipe(
      Effect.andThen(
        Effect.failCause(source === "annotated" ? annotateWorkspaceReceipt(failure, fake) : failure),
      ),
    );
    const live = yield* Effect.exit(host.run(intent));
    guardFailure = undefined;
    if (mode === "blocked") yield* Effect.promise(() => rm(lock, { recursive: true }));
    if (Exit.isSuccess(live)) throw new Error("Expected the guard to refuse removal.");
    const outcome = failureOutcomeFromCause(live.cause);
    expect(outcome.error).toMatchObject({ _tag: refusal._tag, reason: refusal.reason });
    if (
      !(
        outcome.error instanceof WorkspaceRemoveRefusedError ||
        outcome.error instanceof WorkspaceUncertainError
      )
    )
      throw new Error("Expected a typed guard failure.");
    const reply = outcome.error.context?.receipt;
    if (mode === "writable") {
      const replay = yield* Effect.exit(host.run(intent));
      if (Exit.isSuccess(replay)) throw new Error("Expected the stored dirty refusal, not removal.");
      const verdict = failureOutcomeFromCause(replay.cause);
      expect(verdict.error).toMatchObject({ _tag: refusal._tag, reason: "dirty" });
      expect(verdict.error).toEqual(outcome.error);
      expect(verdict.additionalErrors).toEqual([]);
      expect(host.deleted.has(workspaceId)).toBe(false);
      expect(outcome.error.message).not.toContain("/private/checkout/draft");
    } else {
      expect(outcome.error.message).toBe(refusal.message);
      const status = yield* host.target.status({ ...intent, origin: host.origin });
      expect(status.pending).toMatchObject({ delivery: "unknown" });
    }
    if (source === "typed" || mode === "writable" || mode === "blocked")
      expect(reply).toEqual(outcome.workspaceReceipt);
    else {
      expect(reply).toBeUndefined();
      expect(outcome.error).toBe(refusal);
    }
    expect(outcome.workspaceReceipt).toMatchObject({
      requestId: intent.requestId,
      delivery: mode === "writable" ? "settled" : "unknown",
      next: mode === "writable" ? [] : [{ kind: "inspect" }],
    });
    expect(outcome.workspaceReceipt?.completed).toBeUndefined();
    const reason = primaryFailureReason(live.cause);
    expect(reason && Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation)).toBe(
      mode === "cleanup-only" ? "cleanup" : undefined,
    );
    expect(outcome.additionalErrors).toEqual(
      mode === "cleanup-only"
        ? []
        : mode === "blocked"
          ? [
              { role: "cleanup", error: cleanup },
              { role: "cleanup", error: expect.any(StateStoreError) },
            ]
          : [{ role: "cleanup", error: mode === "mixed" ? store : cleanup }],
    );
  }).pipe(Effect.scoped, Effect.runPromise),
);
