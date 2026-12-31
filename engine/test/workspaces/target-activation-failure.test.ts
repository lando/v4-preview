import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { annotateFailureRole, failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import {
  BuildPhaseFailedError,
  EventError,
  StateStoreError,
  WorkspaceNotStartedError,
  WorkspaceUncertainError,
} from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import { Cause, Effect, Exit, type Scope } from "effect";
import type {
  CompletedStep,
  StepCommand,
  WorkspaceActivationError,
  WorkspaceLifecycleCapability,
} from "../../src/workspaces/capabilities.ts";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { receiptFromOwnerCause } from "../../src/workspaces/owner-failure.ts";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

const stopped = { runtime: "stopped", drained: false } as const;

const stoppedWorkspace = Effect.gen(function* () {
  const host = yield* fixture();
  const create = host.create("one");
  const { workspaceId, name, machine, scope } = create;
  const workspace = { workspaceId, name, machine, scope };
  yield* host.run(create);
  yield* host.run({ ...workspace, method: "stop", requestId: "stop-one", generation: 1 });
  const intent = { ...workspace, method: "start", requestId: "start-one", generation: 2 } as const;
  return { host, intent, dispatch: { intent, digest: intentDigest(intent), origin: host.origin } };
});

const startTarget = (
  host: Effect.Success<typeof stoppedWorkspace>["host"],
  adapter: Partial<Pick<WorkspaceLifecycleCapability, "evidence" | "observe">> & {
    readonly activate: Effect.Effect<never, WorkspaceActivationError>;
  },
) => {
  type OtherCommand = Parameters<WorkspaceLifecycleCapability["perform"]>[0];
  function perform(command: StepCommand<"activate">): typeof adapter.activate;
  function perform(command: OtherCommand): ReturnType<WorkspaceLifecycleCapability["perform"]>;
  function perform(
    command: StepCommand<"activate"> | OtherCommand,
  ): Effect.Effect<CompletedStep, WorkspaceActivationError, Scope.Scope> {
    return command.entry.step === "activate"
      ? adapter.activate
      : Effect.die(new Error("Only activation is wired in this fixture."));
  }
  const { activate: _activate, ...overrides } = adapter;
  return makeWorkspaceTarget({
    sampleHeadroom: Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 }),
    lifecycle: {
      evidence: () => Effect.die(new Error("Only a pending token can have activation evidence.")),
      observe: () => Effect.succeed(stopped),
      authorizeStart: () => Effect.void,
      authorizeUse: () => Effect.succeed({ check: Effect.succeed(true) }),
      resolveMaintenanceStop: () => Effect.die(new Error("Only activation is wired in this fixture.")),
      guardRemoval: () => Effect.die(new Error("Only activation is wired in this fixture.")),
      perform,
      ...overrides,
    },
  }).pipe(Effect.provide(host.storeContext));
};

test("a failed activation with exact stopped proof preserves live diagnostics but replays start-failed", () =>
  Effect.gen(function* () {
    const { host, intent, dispatch } = yield* stoppedWorkspace;
    const diagnostic = new BuildPhaseFailedError({
      app: { kind: "user", id: "one", root: AbsolutePath.make(host.root) },
      phase: "app",
      failures: [],
      message: "private workspace build diagnostic",
      remediation: "Inspect the failed build steps.",
    });
    const cleanup = new EventError({
      message: "private workspace cleanup diagnostic",
      remediation: "Inspect the workspace lifecycle events.",
    });
    const target = yield* startTarget(host, {
      activate: Effect.failCause(mergeFailure(Cause.fail(diagnostic), Cause.fail(cleanup), "cleanup")),
    });
    const live = yield* Effect.exit(target.mutate(dispatch));
    if (Exit.isSuccess(live)) throw new Error("Expected activation to fail.");
    const outcome = failureOutcomeFromCause(live.cause);
    expect(outcome.kind).toBe("typed");
    expect(outcome.error).toBe(diagnostic);
    expect(outcome.additionalErrors).toEqual([{ role: "cleanup", error: cleanup }]);
    const receipt = receiptFromOwnerCause(live.cause);
    expect(receipt).toMatchObject({
      requestId: intent.requestId,
      delivery: "settled",
      completed: [],
      workspace: { state: "stopped", generation: 3, reason: "start-failed" },
      next: [],
    });
    expect(receipt?.workspace?.claim).toBeUndefined();

    const reopened = yield* makeWorkspaceTarget({}).pipe(Effect.provide(host.storeContext));
    const replay = yield* Effect.flip(reopened.mutate(dispatch));
    expect(replay).toMatchObject({
      _tag: "WorkspaceNotStartedError",
      reason: "start-failed",
      context: { receipt },
    });
    const status = yield* reopened.status({
      origin: host.origin,
      scope: intent.scope,
      workspaceId: intent.workspaceId,
      requestId: intent.requestId,
    });
    expect(status.pending).toMatchObject({ delivery: "settled", outcome: "start-failed" });
    expect(status.workspace?.claim).toBeUndefined();
    const bucket = yield* openWorkspaceTarget.pipe(Effect.provide(host.storeContext));
    const persisted = yield* Effect.promise(() => readFile(bucket.path, "utf8"));
    expect(persisted).not.toContain(diagnostic.message);
    expect(persisted).not.toContain(cleanup.message);
  }).pipe(Effect.scoped, Effect.runPromise));

const refusal = new WorkspaceNotStartedError({
  reason: "approval-required",
  message: "Workspace approval was not available.",
  remediation: "Review the approval on the hosting installation.",
});

test.each(["cleanup", "evidence", "interruption", "failed observation", "owner uncertainty"] as const)(
  "a %s failure is not a terminal activation verdict",
  (source) =>
    Effect.gen(function* () {
      const { host, intent, dispatch } = yield* stoppedWorkspace;
      let activationEntered = false;
      const target = yield* startTarget(host, {
        evidence: () => Effect.fail(refusal),
        observe: () =>
          activationEntered && source === "failed observation"
            ? Effect.fail(refusal)
            : Effect.succeed(stopped),
        activate: Effect.gen(function* () {
          activationEntered = true;
          switch (source) {
            case "cleanup":
              return yield* Effect.failCause(annotateFailureRole(Cause.fail(refusal), "cleanup"));
            case "evidence":
              return yield* new StateStoreError({
                reason: "io",
                operation: "mutate",
                remediation: "Resume the same request.",
              });
            case "interruption":
              return yield* Effect.interrupt;
            case "failed observation":
              return yield* Effect.fail(refusal);
            case "owner uncertainty":
              return yield* new WorkspaceUncertainError({
                reason: "outcome-unknown",
                message: "The owner lost the activation result.",
                remediation: "Resume the same request.",
              });
            default:
              return source satisfies never;
          }
        }),
      });
      const attempt = yield* Effect.exit(target.mutate(dispatch));
      if (Exit.isSuccess(attempt)) throw new Error("Expected the attempt to fail.");
      if (source === "evidence") {
        expect(failureOutcomeFromCause(attempt.cause).error).toBeInstanceOf(StateStoreError);
        expect(yield* Effect.flip(target.mutate(dispatch))).toMatchObject({
          _tag: "WorkspaceNotStartedError",
          context: { receipt: { delivery: "unfinished" } },
        });
      }
      const reopened = yield* makeWorkspaceTarget({}).pipe(Effect.provide(host.storeContext));
      const status = yield* reopened.status({
        origin: host.origin,
        scope: intent.scope,
        workspaceId: intent.workspaceId,
        requestId: intent.requestId,
      });
      expect(status.pending).toMatchObject({ delivery: "unfinished", completed: [] });
      expect(status.pending).not.toHaveProperty("outcome");
      expect(status.workspace?.claim?.cpus).toBe(source === "failed observation" ? 2 : undefined);
    }).pipe(Effect.scoped, Effect.runPromise),
);
