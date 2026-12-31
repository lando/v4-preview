import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitWorktrees } from "@lando/git/worktrees";
import { withAppDiscovery } from "@lando/landofile/operation-discovery";
import { MAX_COMMAND_WARNING_BYTES } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { MessageWarnEvent } from "@lando/sdk/events";
import { AbsolutePath, ProviderId, planAppIdentity } from "@lando/sdk/schema";
import { EventService, RuntimeProviderRegistry } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Cause, DateTime, Deferred, Effect, Exit, Fiber } from "effect";
import { destroyAppWorktree } from "../../src/operations/app-worktree.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import { makeHarness } from "./destroy-progress-topology-support.ts";

const git = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
};

test.each([
  { outcome: "provider failure", removeGitWorktree: true },
  { outcome: "skipped route withdrawal", removeGitWorktree: true },
  { outcome: "skipped route withdrawal without a collector", removeGitWorktree: true },
  { outcome: "omitted warning", removeGitWorktree: true },
  { outcome: "prior warnings", removeGitWorktree: true },
  { outcome: "partial volume removal", removeGitWorktree: false },
  { outcome: "partial volume removal", removeGitWorktree: true },
  { outcome: "interruption", removeGitWorktree: true },
] as const)(
  "worktree destroy checks only its teardown and reports diagnostics once after $outcome (removeGitWorktree: $removeGitWorktree)",
  async ({ outcome, removeGitWorktree }) => {
    const standalone = outcome === "skipped route withdrawal without a collector";
    const repo = await realpath(await mkdtemp(join(tmpdir(), "lando-worktree-destroy-")));
    try {
      const root = AbsolutePath.make(`${repo}-linked`);
      git(repo, "init", "-q");
      git(
        repo,
        "-c",
        "user.name=Lando Test",
        "-c",
        "user.email=lando@example.test",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-qm",
        "Initial commit",
      );
      git(repo, "worktree", "add", "--detach", root);
      try {
        const volumes = outcome === "partial volume removal";
        const proxyAvailable =
          (volumes && removeGitWorktree) || outcome === "omitted warning" || outcome === "prior warnings";
        const harness = makeHarness({ proxyAvailable });
        const warnings = makeCommandWarnings();
        const failure = new ProviderUnavailableError({
          providerId: "lando",
          operation: "destroy",
          message: "Provider destroy failed",
          remediation: "Restart the provider and retry.",
        });
        const cleanupDefect = new Error("Provider cleanup failed");
        const { exit, notices, trees } = await Effect.runPromise(
          Effect.gen(function* () {
            const events = yield* EventService;
            const started = yield* Deferred.make<void>();
            const warn = (body: string, code?: string) =>
              events
                .publish(MessageWarnEvent.make({ body, code, timestamp: DateTime.nowUnsafe() }))
                .pipe(Effect.ignore);
            const oversized = warn("x".repeat(MAX_COMMAND_WARNING_BYTES));
            if (outcome === "prior warnings") {
              yield* oversized;
              yield* warn("Other app's routes retained", "LANDO_ROUTES_NOT_WITHDRAWN");
            }
            const plan = makeAppliedAppPlanFixture({
              root,
              provider: ProviderId.make("lando"),
              identity: planAppIdentity({ root }),
            });
            let applied = true;
            const registry = makeTestRuntimeProviderRegistry({
              resolveAppliedPlan: (at) => Effect.sync(() => (applied && at === root ? plan : undefined)),
              appliedPlansFor: (at) => Effect.sync(() => (applied && at === root ? [plan] : [])),
              select: () =>
                Effect.succeed({
                  ...TestRuntimeProvider,
                  id: "lando",
                  bringDown: () => {
                    switch (outcome) {
                      case "provider failure":
                        return oversized.pipe(Effect.andThen(Effect.fail(failure)));
                      case "interruption":
                        return oversized.pipe(
                          Effect.andThen(Deferred.succeed(started, undefined)),
                          Effect.andThen(Effect.never),
                          Effect.onInterrupt(() =>
                            warn("Interrupted provider cleanup", "TEST_CLEANUP").pipe(
                              Effect.andThen(Effect.die(cleanupDefect)),
                            ),
                          ),
                        );
                      case "partial volume removal":
                      case "skipped route withdrawal":
                      case "skipped route withdrawal without a collector":
                      case "omitted warning":
                      case "prior warnings":
                        return Effect.gen(function* () {
                          if (outcome === "omitted warning") yield* oversized;
                          applied = false;
                          if (outcome === "partial volume removal")
                            return {
                              kind: "removed",
                              containers: [],
                              volumesRemoved: { data: 1, cache: 0 },
                              skipped: [
                                { appId: plan.id, kind: "volume", resource: "uploads", reason: "in use" },
                              ],
                            };
                          return { kind: "removed", containers: [], volumesRemoved: { data: 0, cache: 0 } };
                        });
                    }
                  },
                }),
            });
            const destroy = destroyAppWorktree(
              { name: root, volumes, removeGitWorktree, force: removeGitWorktree },
              () => Effect.void,
            ).pipe(Effect.provideService(RuntimeProviderRegistry, registry));
            const exit =
              outcome === "interruption"
                ? yield* Effect.gen(function* () {
                    const fiber = yield* Effect.forkChild(destroy);
                    yield* Deferred.await(started).pipe(Effect.timeout("2 seconds"));
                    yield* Fiber.interrupt(fiber);
                    return yield* Fiber.await(fiber);
                  })
                : yield* Effect.exit(destroy);
            return { exit, notices: yield* events.query("message.warn"), trees: yield* gitWorktrees(repo) };
          }).pipe(
            Effect.provideService(CommandWarnings, standalone ? undefined : warnings),
            Effect.provide(Events.layerRuntime),
            (effect) => withAppDiscovery(repo, effect),
            Effect.provide(BunProcessRunner.layer),
            Effect.provide(harness.layer),
          ),
        );

        const linked = trees.filter(({ main, prunable }) => !main && !prunable);
        if (outcome === "prior warnings") {
          expect(exit).toMatchObject({ _tag: "Success", value: { removedGitWorktree: true } });
          expect(linked).toHaveLength(0);
          expect(notices.map(({ code }) => code)).toEqual(["LANDO_ROUTES_NOT_WITHDRAWN"]);
          expect(await Effect.runPromise(warnings.omitted)).toBe(1);
          return;
        }
        expect(linked.map(({ path }) => path)).toEqual([root]);
        expect((await stat(root)).isDirectory()).toBe(true);
        const codes = proxyAvailable
          ? []
          : [outcome === "interruption" ? "TEST_CLEANUP" : "LANDO_ROUTES_NOT_WITHDRAWN"];
        expect(notices.map(({ code }) => code)).toEqual(codes);
        if (!standalone)
          expect((await Effect.runPromise(warnings.list)).map(({ code }) => code)).toEqual(codes);
        expect(await Effect.runPromise(warnings.omitted)).toBe(
          outcome === "provider failure" || outcome === "interruption" || outcome === "omitted warning"
            ? 1
            : 0,
        );
        if (outcome === "partial volume removal" && !removeGitWorktree) {
          expect(Exit.isSuccess(exit)).toBe(true);
          if (Exit.isFailure(exit)) return;
          expect(exit.value).toMatchObject({
            outcome: "destroyed",
            removedGitWorktree: false,
            dataVolumesRemoved: true,
            cacheVolumesRemoved: false,
            skipped: [{ kind: "volume", resource: "uploads", reason: "in use" }],
            landofileEvents: { status: "skipped" },
          });
          return;
        }
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isSuccess(exit)) return;
        const errors = exit.cause.reasons.filter(Cause.isFailReason).map(({ error }) => error);
        switch (outcome) {
          case "provider failure":
            expect(errors).toHaveLength(1);
            expect(errors[0]).toBe(failure);
            break;
          case "partial volume removal":
          case "omitted warning":
          case "skipped route withdrawal":
          case "skipped route withdrawal without a collector":
            expect(errors).toMatchObject([{ _tag: "AppWorktreeError", reason: "teardown-incomplete" }]);
            break;
          case "interruption":
            expect(exit.cause.reasons.filter(Cause.isInterruptReason)).toHaveLength(1);
            expect(exit.cause.reasons.filter(Cause.isDieReason).map(({ defect }) => defect)).toEqual([
              cleanupDefect,
            ]);
            expect(errors).toEqual([]);
            break;
        }
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    } finally {
      await rm(repo, { force: true, recursive: true });
    }
  },
);

test("destroying a worktree app without removing its checkout does not need host Git configuration", async () => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "lando-worktree-keep-")));
  const root = AbsolutePath.make(`${repo}-linked`);
  const previous = process.env.GIT_CONFIG_GLOBAL;
  try {
    git(repo, "init", "-q");
    git(
      repo,
      "-c",
      "user.name=Lando Test",
      "-c",
      "user.email=lando@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-qm",
      "Initial commit",
    );
    git(repo, "worktree", "add", "--detach", root);
    const plan = makeAppliedAppPlanFixture({
      root,
      provider: ProviderId.make("lando"),
      identity: planAppIdentity({ root }),
    });
    let applied = true;
    const harness = makeHarness({
      destroyEffect: Effect.sync(() => {
        applied = false;
      }),
    });
    process.env.GIT_CONFIG_GLOBAL = "";
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const registry = makeTestRuntimeProviderRegistry({
          base: yield* RuntimeProviderRegistry,
          resolveAppliedPlan: (at) => Effect.sync(() => (applied && at === root ? plan : undefined)),
          appliedPlansFor: (at) => Effect.sync(() => (applied && at === root ? [plan] : [])),
        });
        return yield* destroyAppWorktree({ name: root, removeGitWorktree: false }, () => Effect.void).pipe(
          Effect.provideService(RuntimeProviderRegistry, registry),
        );
      }).pipe(
        (effect) => withAppDiscovery(repo, effect),
        Effect.provideService(CommandWarnings, makeCommandWarnings()),
        Effect.provide(Events.layerRuntime),
        Effect.provide(BunProcessRunner.layer),
        Effect.provide(harness.layer),
        Effect.exit,
      ),
    );
    expect(Exit.isSuccess(exit), Exit.isFailure(exit) ? String(exit.cause) : "").toBe(true);
    expect(applied).toBe(false);
    expect((await stat(root)).isDirectory()).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
    await rm(root, { force: true, recursive: true });
    await rm(repo, { force: true, recursive: true });
  }
});
