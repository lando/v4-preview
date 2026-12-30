import { expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import {
  ProviderInternalError,
  StateStoreError,
  WorkspaceAdmissionError,
  WorkspaceRemoveRefusedError,
  WorkspaceSourceError,
  WorkspaceUnavailableError,
} from "@lando/sdk/errors";
import { ADVISORY_LOCK_SUFFIX } from "@lando/state-store/lock";
import { Cause, Effect, Exit } from "effect";
import { intentDigest } from "../../src/workspaces/intent.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";
import { fixture } from "./target-fixture.ts";

test.each(["recorded refusal", "unwritable refusal", "unavailable guard"] as const)(
  "%s keeps cleanup live and uses the recorded diagnostic only when settled",
  (mode) =>
    Effect.gen(function* () {
      const original =
        mode === "unavailable guard"
          ? new WorkspaceUnavailableError({
              reason: "prerequisite-missing",
              message: "The checkout inspector is unavailable.",
              remediation: "Restore the checkout inspector.",
            })
          : new WorkspaceRemoveRefusedError({
              reason: "dirty",
              message: "The guard found local edits in /private/checkout/draft.",
              remediation: "Preserve the edits.",
            });
      const cleanup = new ProviderInternalError({
        providerId: "test",
        operation: "guard",
        message: "Closing the guard failed.",
        remediation: "Inspect the provider.",
      });
      let obstruct: Effect.Effect<void> = Effect.void;
      const host = yield* fixture({
        guards: () =>
          obstruct.pipe(
            Effect.andThen(
              Effect.failCause(mergeFailure(Cause.fail(original), Cause.fail(cleanup), "cleanup")),
            ),
          ),
      });
      const create = host.create("one");
      const { workspaceId, scope, machine, name } = create;
      const base = { workspaceId, scope, machine, name };
      yield* host.run(create);
      yield* host.run({ ...base, method: "stop", generation: 1, requestId: "stop-one" });
      const lock = join(host.root, "workspaces", `target.json${ADVISORY_LOCK_SUFFIX}`);
      if (mode === "unwritable refusal")
        obstruct = Effect.promise(async () => {
          await rm(lock, { force: true });
          await mkdir(lock);
        });
      const intent = { ...base, method: "remove", generation: 2, requestId: "remove-one" } as const;
      const live = yield* Effect.exit(host.run(intent));
      if (mode === "unwritable refusal") yield* Effect.promise(() => rm(lock, { recursive: true }));
      if (Exit.isSuccess(live)) throw new Error("Expected removal refusal.");
      const outcome = failureOutcomeFromCause(live.cause);
      expect(outcome.error).toMatchObject({ _tag: original._tag, reason: original.reason });
      expect(outcome.additionalErrors).toEqual(
        mode === "unwritable refusal"
          ? [
              { role: "cleanup", error: cleanup },
              { role: "cleanup", error: expect.any(StateStoreError) },
            ]
          : [{ role: "cleanup", error: cleanup }],
      );
      if (
        !(
          outcome.error instanceof WorkspaceRemoveRefusedError ||
          outcome.error instanceof WorkspaceUnavailableError
        )
      )
        throw new Error("Expected a typed preflight refusal.");
      if (mode !== "recorded refusal") expect(outcome.error.message).toBe(original.message);
      expect(outcome.error.context?.receipt).toEqual(outcome.workspaceReceipt);
      expect(outcome.workspaceReceipt).toMatchObject({
        requestId: intent.requestId,
        delivery:
          mode === "recorded refusal" ? "settled" : mode === "unavailable guard" ? "undelivered" : "unknown",
        next: mode === "unwritable refusal" ? [{ kind: "inspect" }] : [],
      });
      if (mode === "recorded refusal") {
        const replay = yield* Effect.exit(host.run(intent));
        if (Exit.isSuccess(replay)) throw new Error("Expected the stored verdict.");
        const verdict = failureOutcomeFromCause(replay.cause);
        expect(verdict.error).toEqual(outcome.error);
        expect(outcome.error.message).not.toContain("/private/checkout/draft");
        expect(verdict.additionalErrors).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["preflight", "admission", "budget refusal"] as const)(
  "%s headroom failure keeps cleanup and the matching receipt",
  (stage) =>
    Effect.gen(function* () {
      const host = yield* fixture();
      const create = host.create("one");
      const intent = {
        workspaceId: create.workspaceId,
        name: create.name,
        machine: create.machine,
        scope: create.scope,
        method: "start",
        generation: 2,
        requestId: "start-one",
      } as const;
      yield* host.run(create);
      yield* host.run({ ...intent, method: "stop", generation: 1, requestId: "stop-one" });
      const unavailable = new WorkspaceUnavailableError({
        reason: "prerequisite-missing",
        message: "Memory sampling is unavailable.",
        remediation: "Restore sampling.",
      });
      const cleanup = new WorkspaceUnavailableError({
        reason: "prerequisite-missing",
        message: "Closing the sampler failed.",
        remediation: "Inspect the sampler.",
      });
      const original =
        stage === "budget refusal"
          ? new WorkspaceAdmissionError({
              reason: "budget-unknown",
              message: "The memory limit in /private/host/config could not be determined.",
              remediation: "Inspect the host budget.",
            })
          : unavailable;
      const cause = mergeFailure(Cause.fail(original), Cause.fail(cleanup), "cleanup");
      let samples = 0;
      const target = yield* makeWorkspaceTarget({
        lifecycle: {
          observe: () => Effect.succeed({ runtime: "stopped", drained: true }),
          perform: () => Effect.die(new Error("Admission should not reach work.")),
          evidence: () => Effect.die(new Error("There is no step to confirm.")),
          resolveMaintenanceStop: () => Effect.die(new Error("There is no stop to confirm.")),
          guardRemoval: () => Effect.die(new Error("There is no removal to guard.")),
          authorizeStart: () => Effect.void,
          authorizeUse: () => Effect.succeed({ check: Effect.succeed(true) }),
        },
        sampleHeadroom: Effect.suspend(() =>
          ++samples === 1 && stage !== "preflight"
            ? Effect.succeed({ detectedCpus: 8, detectedMemoryBytes: 32 * 1024 ** 3 })
            : Effect.failCause(cause),
        ),
      }).pipe(Effect.provide(host.storeContext));
      const run = () => target.mutate({ intent, origin: host.origin, digest: intentDigest(intent) });
      const live = yield* Effect.exit(run());
      if (Exit.isSuccess(live)) throw new Error("Expected admission to fail.");
      const outcome = failureOutcomeFromCause(live.cause);
      expect(outcome.additionalErrors).toEqual([{ role: "cleanup", error: cleanup }]);
      expect(outcome.error).toMatchObject({
        _tag: original._tag,
        reason: original.reason,
      });
      if (
        !(
          outcome.error instanceof WorkspaceUnavailableError ||
          outcome.error instanceof WorkspaceAdmissionError
        )
      )
        throw new Error("Expected typed headroom failure.");
      if (stage === "budget refusal") {
        const replay = yield* Effect.result(run());
        if (replay._tag !== "Failure") throw new Error("Expected the stored budget refusal.");
        expect(replay.failure).toEqual(outcome.error);
        expect(outcome.error.message).not.toContain("/private/host/config");
      } else expect(outcome.error.message).toBe(original.message);
      expect(outcome.error.context?.receipt).toEqual(outcome.workspaceReceipt);
      expect(outcome.workspaceReceipt).toMatchObject({
        requestId: intent.requestId,
        delivery: stage === "budget refusal" ? "settled" : "undelivered",
        next: [],
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["resumed revocation", "first revocation", "workspace lock"] as const)(
  "%s failure reports only confirmed create progress",
  (mode) =>
    Effect.gen(function* () {
      const first = mode === "first revocation";
      const interrupted = new StateStoreError({
        reason: "io",
        operation: "activate",
        remediation: "Inspect storage.",
      });
      const host = yield* fixture({
        after: ({ entry }) => (entry.step === "activate" ? Effect.fail(interrupted) : Effect.void),
      });
      const offer = { label: "builder", generation: "first" };
      yield* host.target.publishOffer({
        ...offer,
        repository: host.repository,
        maxWorkspaces: 1,
        maxTransferBytes: 1024,
        requireWorkspaceTrust: false,
        allow: [],
      });
      const scope = { installationId: "client-one", projectId: "clone-one", offer };
      const origin = { origin: "ssh", installationId: scope.installationId } as const;
      const intent = { ...host.create("one"), scope, maxTransferBytes: 1024 };
      if (!first) expect(yield* Effect.flip(host.run(intent, origin))).toBe(interrupted);
      if (mode !== "workspace lock") yield* host.target.revokeOffer(offer.label);
      const lock =
        mode === "workspace lock"
          ? join(host.root, "operation-locks", `workspace-${intent.workspaceId}${ADVISORY_LOCK_SUFFIX}`)
          : join(host.root, "workspaces", `target.json${ADVISORY_LOCK_SUFFIX}`);
      yield* Effect.promise(async () => {
        await rm(lock, { force: true });
        await mkdir(lock);
      });
      const live = yield* Effect.exit(host.run(intent, origin)).pipe(
        Effect.ensuring(Effect.promise(() => rm(lock, { recursive: true }))),
      );
      if (Exit.isSuccess(live)) throw new Error("Expected preflight to fail.");
      const outcome = failureOutcomeFromCause(live.cause);
      expect(outcome.error).toBeInstanceOf(StateStoreError);
      expect(outcome.workspaceReceipt).toEqual({
        requestId: intent.requestId,
        workspaceId: intent.workspaceId,
        method: "create",
        machine: intent.machine,
        delivery: first ? "unknown" : "unfinished",
        ...(first ? {} : { completed: ["checkout"] }),
        next: [
          {
            kind: "inspect",
            id: "apps:workspace:status",
            args: { workspace: intent.workspaceId },
            flags: {},
            on: "client",
            reason: "learn-outcome",
          },
        ],
      });
      if (mode !== "workspace lock")
        expect(yield* Effect.flip(host.run(intent, origin))).toMatchObject({
          _tag: "WorkspaceMachineError",
          denial: first ? "not-offered" : "revoked",
        });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("an incomplete-history refusal gives the same guidance live and on replay", () =>
  Effect.gen(function* () {
    let probes = 0;
    const host = yield* fixture({
      probeSource: () =>
        Effect.sync(() => {
          probes += 1;
          return Effect.fail(
            new WorkspaceSourceError({
              reason: "incomplete-history",
              message: "The project is a partial clone, so it does not hold every file of its history.",
              remediation: "Owner-only remedy at /private/host/project.",
            }),
          );
        }).pipe(Effect.flatten),
    });
    const intent = host.create("one");

    const live = yield* Effect.exit(host.run(intent));
    if (Exit.isSuccess(live)) throw new Error("Expected the source probe to refuse the create.");
    const liveError = failureOutcomeFromCause(live.cause).error;
    if (!(liveError instanceof WorkspaceSourceError)) throw new Error("Expected a source refusal.");

    const replay = yield* Effect.exit(host.run(intent));
    if (Exit.isSuccess(replay)) throw new Error("Expected the stored source refusal to replay.");
    const replayError = failureOutcomeFromCause(replay.cause).error;
    if (!(replayError instanceof WorkspaceSourceError))
      throw new Error("Expected a replayed source refusal.");

    expect(liveError.remediation).toBe(replayError.remediation);
    expect(liveError.remediation).toContain("git fetch --unshallow");
    expect(liveError.remediation).toContain("git fetch --refetch --no-filter");
    expect(liveError.remediation).not.toContain("/private/host/project");
    expect(probes).toBe(1);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["probeSource", "checkout", "resolveAgent"] as const)(
  "an SSH create keeps an owner host path out of the remediation when %s fails",
  (stage) =>
    Effect.gen(function* () {
      const hostPath = "/private/host/checkout";
      const failure = () =>
        new WorkspaceSourceError({
          reason: "not-a-repository",
          message: "The project could not be read.",
          remediation: `Inspect ${hostPath} and retry.`,
        });
      const host = yield* fixture({
        ...(stage === "probeSource" ? { probeSource: () => Effect.fail(failure()) } : {}),
        ...(stage === "checkout"
          ? { before: ({ entry }) => (entry.step === "checkout" ? Effect.fail(failure()) : Effect.void) }
          : {}),
        ...(stage === "resolveAgent" ? { resolveAgent: () => Effect.fail(failure()) } : {}),
      });
      const offer = { label: "builder", generation: "first" };
      yield* host.target.publishOffer({
        ...offer,
        repository: host.repository,
        maxWorkspaces: 1,
        maxTransferBytes: 1024,
        requireWorkspaceTrust: false,
        allow: ["agent"],
      });
      const scope = { installationId: "client-one", projectId: "clone-one", offer };
      const origin = { origin: "ssh", installationId: scope.installationId } as const;
      const intent = {
        ...host.create("one"),
        scope,
        maxTransferBytes: 1024,
        ...(stage === "resolveAgent" ? { agent: "worker" } : {}),
      };

      const result = yield* Effect.exit(host.run(intent, origin));
      if (Exit.isSuccess(result)) throw new Error("Expected the SSH create to fail.");
      const error = failureOutcomeFromCause(result.cause).error;
      if (!(error instanceof WorkspaceSourceError)) throw new Error("Expected a source failure.");
      expect(error.remediation).not.toContain(hostPath);
    }).pipe(Effect.scoped, Effect.runPromise),
);
