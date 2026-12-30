import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { annotateWorkspaceReceipt, failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import {
  ProviderInternalError,
  WorkspaceExportError,
  WorkspaceNotStartedError,
  WorkspaceUnavailableError,
  WorkspaceUncertainError,
  WorkspaceUseEndedError,
} from "@lando/sdk/errors";
import type { WorkspaceReceipt } from "@lando/sdk/schema";
import { Cause, Effect, Exit } from "effect";
import type { WorkspaceCapabilityError } from "../../src/workspaces/capabilities.ts";
import { fixture } from "./target-fixture.ts";

const scenarios = [
  ["create", "timeout"],
  ["remove", "timeout"],
  ["create", "unavailable"],
  ["remove", "unavailable"],
  ["create", "export"],
  ["remove", "export"],
  ["create", "use ended"],
  ["remove", "use ended"],
] as const;

test.each(scenarios)("journaled %s reports live %s without accepting the owner's verdict", (method, mode) =>
  Effect.gen(function* () {
    const step = method === "create" ? "activate" : "prune";
    const completed = method === "create" ? ["worktree", "clear-staging"] : ["destroy"];
    const diagnostic = "Private step diagnostic: /private/checkout/draft";
    const cleanup = new ProviderInternalError({
      providerId: "test",
      operation: step,
      message: "Private rollback diagnostic.",
      remediation: "Inspect the provider.",
    });
    let failure: Effect.Effect<void, WorkspaceCapabilityError> = Effect.void;
    const host = yield* fixture({
      before: ({ entry }) => (entry.step === step ? failure : Effect.void),
      uncertainEvidenceFor: step,
    });
    const create = host.create("one");
    const { workspaceId, name, machine, scope } = create;
    const workspace = { workspaceId, name, machine, scope };
    if (method === "remove") {
      yield* host.run(create);
      yield* host.run({ ...workspace, method: "stop", requestId: "stop-one", generation: 1 });
    }
    const intent =
      method === "create"
        ? create
        : ({ ...workspace, method, requestId: "remove-one", generation: 2 } as const);
    const fake: WorkspaceReceipt = {
      workspaceId,
      machine,
      method,
      requestId: intent.requestId,
      delivery: "settled",
      completed: [...completed, step],
      next: [],
    };
    const props = {
      message: diagnostic,
      remediation: "Inspect the owner.",
      context: { receipt: fake },
    };
    const error = (() => {
      switch (mode) {
        case "timeout":
          return new WorkspaceUncertainError({ ...props, reason: "timeout" });
        case "unavailable":
          return new WorkspaceUnavailableError({ ...props, reason: "prerequisite-missing" });
        case "export":
          return new WorkspaceExportError({ ...props, reason: "unstable" });
        case "use ended":
          return new WorkspaceUseEndedError({ ...props, reason: "expired" });
      }
    })();
    failure = Effect.failCause(
      annotateWorkspaceReceipt(mergeFailure(Cause.fail(error), Cause.fail(cleanup), "rollback"), fake),
    );

    const live = yield* Effect.exit(host.run(intent));
    if (Exit.isSuccess(live)) throw new Error("Expected journaled work to fail.");
    const outcome = failureOutcomeFromCause(live.cause);
    expect(outcome.error).toMatchObject({
      _tag: error._tag,
      reason: error.reason,
      message: diagnostic,
      context: { receipt: outcome.workspaceReceipt },
    });
    expect(outcome.additionalErrors).toEqual([{ role: "rollback", error: cleanup }]);
    expect(outcome.workspaceReceipt).toMatchObject({
      method,
      requestId: intent.requestId,
      delivery: "unfinished",
      completed,
      workspace: { state: "partial" },
    });
    const status = yield* host.target.status({ ...intent, origin: host.origin });
    expect(status.pending).toMatchObject({ delivery: "unfinished", completed });
    expect(status.pending).not.toHaveProperty("outcome");
    const persisted = yield* Effect.promise(() =>
      readFile(join(host.root, "workspaces", "target.json"), "utf8"),
    );
    expect(persisted).not.toContain(diagnostic);
    expect(persisted).not.toContain(cleanup.message);

    if (mode === "timeout") {
      const retry = yield* Effect.flip(host.run(intent));
      expect(retry).toMatchObject({
        _tag: "WorkspaceUncertainError",
        reason: "outcome-unknown",
        context: { receipt: { delivery: "unfinished", completed } },
      });
    }
  }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([
  ["create", "timeout"],
  ["stop", "timeout"],
  ["create", "approval-required"],
  ["stop", "approval-required"],
] as const)("a final %s observation reports live %s and leaves a checkpoint", (method, reason) =>
  Effect.gen(function* () {
    const props = {
      message: "The observer could not verify the exact workspace.",
      remediation: "Inspect the observer.",
    };
    const failure =
      reason === "timeout"
        ? new WorkspaceUncertainError({ ...props, reason })
        : new WorkspaceNotStartedError({ ...props, reason });
    let activated = false;
    let checkingStopped = false;
    let stopDispatches = 0;
    const host = yield* fixture({
      before: ({ entry }) =>
        Effect.sync(() => {
          if (checkingStopped && entry.step === "stop") stopDispatches += 1;
        }),
      after: ({ entry }) =>
        Effect.sync(() => {
          if (entry.step === "activate") activated = true;
        }),
      observe: ({ state }) =>
        (method === "create" && activated) || (checkingStopped && state === "stopping")
          ? Effect.fail(failure)
          : undefined,
    });
    const create = host.create("one");
    const { workspaceId, name, machine, scope } = create;
    const workspace = { workspaceId, name, machine, scope };
    if (method === "stop") {
      yield* host.run(create);
      yield* host.run({ ...workspace, method, requestId: "initial-stop", generation: 1 });
      checkingStopped = true;
    }
    const intent =
      method === "create"
        ? create
        : ({ ...workspace, method, requestId: "verify-stop", generation: 2 } as const);

    const live = yield* Effect.exit(host.run(intent));
    if (Exit.isSuccess(live)) throw new Error("Expected the observer failure to fail the attempt.");
    const outcome = failureOutcomeFromCause(live.cause);
    expect(outcome.error).toMatchObject({
      _tag: failure._tag,
      reason,
      message: failure.message,
      context: { receipt: outcome.workspaceReceipt },
    });
    expect(outcome.workspaceReceipt).toMatchObject({
      requestId: intent.requestId,
      delivery: "unfinished",
      completed: method === "create" ? ["worktree", "clear-staging", "activate"] : [],
      workspace: { state: "partial" },
    });
    expect(stopDispatches).toBe(0);
    activated = false;
    checkingStopped = false;
    const status = yield* host.target.status({ ...intent, origin: host.origin });
    expect(status.pending?.delivery).toBe("unfinished");
    expect(status.pending).not.toHaveProperty("outcome");
  }).pipe(Effect.scoped, Effect.runPromise),
);
