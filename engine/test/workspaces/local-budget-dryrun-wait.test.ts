import { expect, setDefaultTimeout, test } from "bun:test";
import { access, chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { WorkspaceAdmissionError, WorkspaceSourceError } from "@lando/sdk/errors";
import { AbsolutePath, ProviderId } from "@lando/sdk/schema";
import { HostEnvironment, type LandoEvent, PathsService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { layerAt } from "@lando/state-store/service";
import { Duration, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import type { Headroom } from "../../src/workspaces/capabilities.ts";
import { workspaceClient } from "../../src/workspaces/client.ts";
import { WaitSleep, withCapacityWait } from "../../src/workspaces/local/wait.ts";
import {
  HostHeadroom,
  dryRunLocalCreateWorkspace,
  localWorkspaceBudget,
  openLocalWorkspaceReads,
  openLocalWorkspaces,
  whereAmI,
} from "../../src/workspaces/local.ts";
import { openWorkspaceTarget } from "../../src/workspaces/state.ts";
import { type LocalFixture, withLocalFixture } from "./local-adapters-fixture.ts";

setDefaultTimeout(30_000);

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const services = "  web:\n    type: nginx\n";

const open = (fixture: LocalFixture) => Effect.flatMap(whereAmI(fixture.projectRoot), openLocalWorkspaces);

const deterministicSleep = (onSleep?: (delayMs: number, elapsedMs: number) => void) => {
  let elapsed = 0;
  return (delayMs: number) =>
    Effect.suspend(() => {
      elapsed += delayMs;
      onSleep?.(delayMs, elapsed);
      return TestClock.adjust(Duration.millis(delayMs));
    });
};

test("workspace:budget shows defaults without writing target.json, sets partial and full budgets, and allows overcommitted budgets", () =>
  withLocalFixture({ services, routes: false }, async (fixture) => {
    const freshDataRoot = join(fixture.parent, "budget-only-data");
    const freshPaths = makeLandoPaths({
      userDataRoot: freshDataRoot,
      userCacheRoot: join(fixture.parent, "budget-only-cache"),
      userConfRoot: join(fixture.parent, "budget-only-conf"),
      systemPluginRoot: join(fixture.parent, "budget-only-sys"),
    });
    const baseLayer = Layer.mergeAll(
      layerAt(freshPaths.roots),
      BunFileSystem.layer,
      BunProcessRunner.layer,
      PrivateFileAccessService.layer,
      Layer.succeed(PathsService, freshPaths),
    );
    const runBudget = <A, E>(
      effect: Effect.Effect<
        A,
        E,
        | import("@lando/sdk/services").StateStore
        | import("@lando/sdk/services").FileSystem
        | import("@lando/sdk/services").ProcessRunner
      >,
      sample: Headroom,
    ) =>
      Effect.runPromise(
        effect.pipe(Effect.provide(Layer.merge(baseLayer, HostHeadroom.layerWith(Effect.succeed(sample))))),
      );

    // Read-only show on clean host writes nothing to userDataRoot.
    const shown = await runBudget(localWorkspaceBudget(), {
      detectedCpus: 8,
      detectedMemoryBytes: 16 * GiB,
      availableMemoryBytes: 10 * GiB,
      loadAverage1m: 0.5,
    });
    expect(shown).toEqual({
      budget: { cpus: 8, memoryBytes: 8 * GiB },
      source: "default",
      claimed: { cpus: 0, memoryBytes: 0 },
      overcommitted: false,
      headroom: {
        detectedCpus: 8,
        detectedMemoryBytes: 16 * GiB,
        availableMemoryBytes: 10 * GiB,
        effectiveAvailableMemoryBytes: 10 * GiB,
        loadAverage1m: 0.5,
      },
    });
    await expect(access(freshDataRoot)).rejects.toMatchObject({ code: "ENOENT" });

    // Undetectable host memory reports source: "unknown" without guessing a budget.
    const unknown = await runBudget(localWorkspaceBudget(), { detectedCpus: 4 });
    expect(unknown).toEqual({
      source: "unknown",
      claimed: { cpus: 0, memoryBytes: 0 },
      overcommitted: false,
      headroom: { detectedCpus: 4 },
    });
    await expect(access(freshDataRoot)).rejects.toMatchObject({ code: "ENOENT" });

    // --reset when already unset writes nothing to userDataRoot.
    const resetUnset = await runBudget(localWorkspaceBudget({ reset: true }), {
      detectedCpus: 8,
      detectedMemoryBytes: 16 * GiB,
    });
    expect(resetUnset).toMatchObject({
      budget: { cpus: 8, memoryBytes: 8 * GiB },
      source: "default",
    });
    await expect(access(freshDataRoot)).rejects.toMatchObject({ code: "ENOENT" });

    // Setting only --memory when CPUs are detected but memory isn't uses the independently detected CPU default!
    const partialMemory = await runBudget(localWorkspaceBudget({ memoryBytes: 2 * GiB }), {
      detectedCpus: 4,
    });
    expect(partialMemory).toMatchObject({
      budget: { cpus: 4, memoryBytes: 2 * GiB },
      source: "configured",
    });

    // --reset clears the configured budget back to detected defaults.
    const resetConfigured = await runBudget(localWorkspaceBudget({ reset: true }), {
      detectedCpus: 8,
      detectedMemoryBytes: 16 * GiB,
    });
    expect(resetConfigured).toMatchObject({
      budget: { cpus: 8, memoryBytes: 8 * GiB },
      source: "default",
    });

    // Setting only --cpus on an undetectable-memory host fails budget-unknown naming --memory.
    const partialUnknown = await runBudget(Effect.flip(localWorkspaceBudget({ cpus: 4 })), {
      detectedCpus: 4,
    });
    expect(partialUnknown).toBeInstanceOf(WorkspaceAdmissionError);
    expect(partialUnknown).toMatchObject({
      reason: "budget-unknown",
      remediation: expect.stringContaining("--memory"),
    });

    // Setting both --cpus and --memory on an undetectable host succeeds.
    const configured = await runBudget(localWorkspaceBudget({ cpus: 3, memoryBytes: 2 * GiB }), {
      detectedCpus: 4,
    });
    expect(configured).toMatchObject({
      budget: { cpus: 3, memoryBytes: 2 * GiB },
      source: "configured",
      overcommitted: false,
    });

    // Setting only --cpus preserves configured memory.
    const updatedCpus = await runBudget(localWorkspaceBudget({ cpus: 1.5 }), { detectedCpus: 4 });
    expect(updatedCpus).toMatchObject({
      budget: { cpus: 1.5, memoryBytes: 2 * GiB },
      source: "configured",
    });

    // Setting a budget below current claims succeeds as overcommitted and blocks new admissions.
    const headroom = HostHeadroom.layerWith(
      Effect.succeed({
        detectedCpus: 8,
        detectedMemoryBytes: 32 * GiB,
        availableMemoryBytes: 16 * GiB,
      }),
    );
    const local = await Effect.runPromise(fixture.provide(open(fixture)));
    await Effect.runPromise(
      fixture.provide(
        local.create({ name: "one", cpus: 2, memoryBytes: GiB }).pipe(Effect.provide(headroom)),
      ),
    );
    const lowered = await Effect.runPromise(
      fixture.provide(
        localWorkspaceBudget({ cpus: 1, memoryBytes: 512 * MiB }).pipe(Effect.provide(headroom)),
      ),
    );
    expect(lowered).toMatchObject({
      budget: { cpus: 1, memoryBytes: 512 * MiB },
      source: "configured",
      claimed: { cpus: 2, memoryBytes: GiB },
      overcommitted: true,
    });
    const blocked = await Effect.runPromise(
      Effect.flip(
        fixture.provide(
          local.create({ name: "two", cpus: 0.5, memoryBytes: 256 * MiB }).pipe(Effect.provide(headroom)),
        ),
      ),
    );
    expect(blocked).toMatchObject({ _tag: "WorkspaceAdmissionError", reason: "over-budget" });
  }));

test("dry-run writes nothing to userDataRoot, never evaluates .lando.ts, and handles budget-unknown and fits-after-reconcile", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-workspace-dryrun-")));
  try {
    const repo = join(root, "shop");
    await mkdir(repo, { recursive: true });
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      XDG_CONFIG_HOME: join(home, "xdg"),
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (...args: readonly string[]) => {
      const out = Bun.spawnSync(
        ["git", "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
        { cwd: repo, env },
      );
      if (!out.success) throw new Error(out.stderr.toString());
    };
    git("init", "-q", "--initial-branch=main");
    // An unapproved .lando.ts that would throw immediately if evaluated.
    await writeFile(join(repo, ".lando.ts"), 'throw new Error("dry-run must never read project config");\n');
    git("add", "-A");
    git("commit", "-qm", "initial");

    const dataRoot = join(root, "data");
    const paths = makeLandoPaths({
      userDataRoot: dataRoot,
      userCacheRoot: join(root, "cache"),
      userConfRoot: join(root, "conf"),
      systemPluginRoot: join(root, "sys"),
    });
    const baseLayer = Layer.mergeAll(
      layerAt(paths.roots),
      BunFileSystem.layer,
      BunProcessRunner.layer,
      PrivateFileAccessService.layer,
      Layer.succeed(PathsService, paths),
      Layer.succeed(HostEnvironment, env),
      Layer.succeed(RuntimeProviderRegistry, makeTestRuntimeProviderRegistry()),
    );

    const healthy = await Effect.runPromise(
      dryRunLocalCreateWorkspace(repo, { name: "fix-cart" }).pipe(
        Effect.provide(
          Layer.merge(
            baseLayer,
            HostHeadroom.layerWith(
              Effect.succeed({
                detectedCpus: 4,
                detectedMemoryBytes: 16 * GiB,
                availableMemoryBytes: 8 * GiB,
                loadAverage1m: 0.25,
              }),
            ),
          ),
        ),
      ),
    );
    expect(healthy).toEqual({
      mode: "local",
      chosen: "local",
      candidates: [
        {
          machine: "local",
          verdict: "fits",
          reason: "first-fit",
          budget: { cpus: 4, memoryBytes: 8 * GiB },
          claimed: { cpus: 0, memoryBytes: 0 },
          reclaimable: { cpus: 0, memoryBytes: 0 },
          requested: { cpus: 2, memoryBytes: 4 * GiB, enforcement: "pending" },
          headroom: {
            detectedCpus: 4,
            detectedMemoryBytes: 16 * GiB,
            availableMemoryBytes: 8 * GiB,
            effectiveAvailableMemoryBytes: 8 * GiB,
            loadAverage1m: 0.25,
          },
        },
      ],
    });
    // Zero files or directories created under userDataRoot!
    await expect(readdir(dataRoot)).rejects.toMatchObject({ code: "ENOENT" });

    // budget-unknown returns verdict: "refused" without chosen and without fabricated zeroes.
    const unknown = await Effect.runPromise(
      dryRunLocalCreateWorkspace(repo, { name: "fix-cart" }).pipe(
        Effect.provide(Layer.merge(baseLayer, HostHeadroom.layerWith(Effect.succeed({ detectedCpus: 4 })))),
      ),
    );
    expect(unknown).toEqual({
      mode: "local",
      candidates: [
        {
          machine: "local",
          verdict: "refused",
          reason: "budget-unknown",
          claimed: { cpus: 0, memoryBytes: 0 },
          headroom: { detectedCpus: 4 },
        },
      ],
    });
    expect(unknown.chosen).toBeUndefined();
    await expect(readdir(dataRoot)).rejects.toMatchObject({ code: "ENOENT" });

    // Dirty checkout without --ref refuses source-dirty and still writes nothing.
    await writeFile(join(repo, "dirty.txt"), "uncommitted\n");
    const dirty = await Effect.runPromise(
      Effect.flip(
        dryRunLocalCreateWorkspace(repo, { name: "fix-cart" }).pipe(
          Effect.provide(
            Layer.merge(
              baseLayer,
              HostHeadroom.layerWith(Effect.succeed({ detectedCpus: 4, detectedMemoryBytes: 16 * GiB })),
            ),
          ),
        ),
      ),
    );
    expect(dirty).toBeInstanceOf(WorkspaceSourceError);
    expect(dirty).toMatchObject({ reason: "source-dirty" });
    await expect(readdir(dataRoot)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a dry run refuses a project that no workspace can be put beside, as create does",
  () =>
    withLocalFixture({ services, projectFolder: `code/${"p".repeat(230)}` }, async (fixture) => {
      const code = dirname(fixture.projectRoot);
      const refuse = (name: string) =>
        Effect.runPromise(
          Effect.flip(fixture.provide(dryRunLocalCreateWorkspace(fixture.projectRoot, { name }))),
        );
      expect(await refuse("fix-cart")).toMatchObject({
        _tag: "GitRepositoryError",
        remediation: expect.stringContaining("at most 6 characters"),
      });
      await chmod(code, 0o555);
      try {
        expect(await refuse("fix")).toMatchObject({ _tag: "GitRepositoryError", paths: [code] });
      } finally {
        await chmod(code, 0o755);
      }
      expect(fixture.planCalls).toEqual([]);
    }),
);

test("--ttl sets expiresAt on create and start, reports expired in status, and reconciles on the next mutation", () =>
  withLocalFixture({ services, routes: false }, async (fixture) => {
    const headroom = HostHeadroom.layerWith(
      Effect.succeed({
        detectedCpus: 1,
        detectedMemoryBytes: 4 * GiB,
        availableMemoryBytes: 2 * GiB,
      }),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const local = yield* open(fixture);
        const created = yield* local.create({ name: "ttl-a", cpus: 1, memoryBytes: 512 * MiB, ttlMs: 5_000 });
        expect(created.receipt.workspace?.expiresAt).toBeDefined();
        expect(created.receipt.workspace?.expired).toBe(false);
        const firstExpiry = created.receipt.workspace?.expiresAt;

        // Idempotent start renews TTL and advances generation.
        yield* TestClock.adjust("2 seconds");
        const refreshed = yield* local.start({ workspace: "ttl-a", ttlMs: 10_000 });
        expect(refreshed.receipt.workspace?.generation).toBe(2);
        expect(refreshed.receipt.workspace?.expiresAt).not.toBe(firstExpiry);
        expect(refreshed.receipt.workspace?.expired).toBe(false);

        // Advance past expiry: status reports expired: true and budget reports expiredClaimed without mutating target.json.
        yield* TestClock.adjust("11 seconds");
        const reads = yield* openLocalWorkspaceReads(fixture.projectRoot);
        const status = yield* reads.status("ttl-a");
        expect(status.workspace?.expired).toBe(true);
        expect(status.workspace?.state).toBe("running");
        const budgetWithExpired = yield* localWorkspaceBudget();
        expect(budgetWithExpired).toMatchObject({
          claimed: { cpus: 1, memoryBytes: 512 * MiB },
          expiredClaimed: { cpus: 1, memoryBytes: 512 * MiB },
        });

        // A workspace with an unconfirmed expiry stop is NOT reclaimable and must be excluded from expiredClaimed.
        const targetBucket = yield* openWorkspaceTarget;
        const beforeStop = yield* targetBucket.get;
        if (beforeStop === null) throw new Error("Expected target state.");
        yield* targetBucket.set({
          ...beforeStop,
          workspaces: beforeStop.workspaces.map((ws) =>
            ws.name === "ttl-a"
              ? {
                  ...ws,
                  expiryStop: {
                    phase: "pending" as const,
                    token: "stop_pending_1",
                    generation: ws.generation,
                    expiresAtMs: ws.expiresAtMs ?? 0,
                  },
                }
              : ws,
          ),
        });
        const budgetWithPendingStop = yield* localWorkspaceBudget();
        expect(budgetWithPendingStop.expiredClaimed).toBeUndefined();
        yield* targetBucket.set(beforeStop);

        // Dry-run sees fits-after-reconcile because ttl-a is running and expired.
        const quoted = yield* dryRunLocalCreateWorkspace(fixture.projectRoot, {
          name: "ttl-b",
          cpus: 1,
          memoryBytes: 512 * MiB,
        });
        expect(quoted).toMatchObject({
          mode: "local",
          chosen: "local",
          candidates: [
            {
              verdict: "fits-after-reconcile",
              reclaimable: { cpus: 1, memoryBytes: 512 * MiB },
            },
          ],
        });

        // Creating ttl-b reconciles expired ttl-a (stopping it) and admits ttl-b.
        const second = yield* local.create({ name: "ttl-b", cpus: 1, memoryBytes: 512 * MiB });
        expect(second.receipt.workspace?.state).toBe("running");
        const afterStatus = yield* reads.status("ttl-a");
        expect(afterStatus.workspace?.state).toBe("stopped");
        expect(afterStatus.workspace?.claim).toBeUndefined();

        // An out-of-band stopped workspace (still holding its claim in target.json, file sync drained)
        // must be observed as drained and counted as reclaimable on --dry-run.
        const wsBDir = second.receipt.workspace?.directory;
        if (wsBDir === undefined) throw new Error("Expected ttl-b directory.");
        const wsBRoot = AbsolutePath.make(wsBDir);
        const registry = yield* RuntimeProviderRegistry;
        const applied = yield* registry.resolveAppliedPlan(wsBRoot, undefined, "exact");
        if (applied === undefined) throw new Error("Expected applied plan for ttl-b.");
        const provider = yield* registry.select(ProviderId.make("test"));
        yield* provider.bringDown({ app: applied.id }, { containers: "stop" });
        const quotedStopped = yield* dryRunLocalCreateWorkspace(fixture.projectRoot, {
          name: "ttl-c",
          cpus: 1,
          memoryBytes: 512 * MiB,
        });
        expect(quotedStopped).toMatchObject({
          mode: "local",
          chosen: "local",
          candidates: [
            {
              verdict: "fits-after-reconcile",
              reclaimable: { cpus: 1, memoryBytes: 512 * MiB },
            },
          ],
        });
      }).pipe(fixture.provide, Effect.provide(headroom), Effect.provide(TestClock.layer())),
    );
  }));

test("--wait aligns sleep with expiry, emits wait announcements, retries create and start with new requests, and fails wait-expired on timeout", () => {
  const events: LandoEvent[] = [];
  return withLocalFixture(
    { services, routes: false, onEvent: (event) => events.push(event) },
    async (fixture) => {
      let available = 2 * GiB;
      const headroom = HostHeadroom.layerWith(
        Effect.sync(() => ({
          detectedCpus: 1,
          detectedMemoryBytes: 4 * GiB,
          availableMemoryBytes: available,
        })),
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const local = yield* open(fixture);
          // Occupy full 1 CPU budget with workspace "one" (TTL 3s so expiry-aware clamping wakes right at t=3000ms).
          yield* local.create({ name: "one", cpus: 1, memoryBytes: 512 * MiB, ttlMs: 3_000 });

          // --wait 0 makes exactly one attempt and fails over-budget (not wait-expired).
          const zeroWait = yield* Effect.flip(
            local.create({ name: "two", cpus: 1, memoryBytes: 512 * MiB, waitMs: 0 }),
          );
          expect(zeroWait).toMatchObject({ _tag: "WorkspaceAdmissionError", reason: "over-budget" });

          // --wait 1s expires before the 3s TTL -> wait-expired with settled refusal receipt and an informative message.
          events.length = 0;
          const expiredError = yield* Effect.flip(
            local.create({ name: "two", cpus: 1, memoryBytes: 512 * MiB, waitMs: 1_000 }),
          ).pipe(Effect.provideService(WaitSleep, deterministicSleep()));
          expect(expiredError).toMatchObject({
            _tag: "WorkspaceAdmissionError",
            reason: "wait-expired",
            context: { receipt: { delivery: "settled", method: "create" } },
          });
          expect(events.filter((event) => event._tag === "message.info").map((event) => event.body)).toEqual([
            expect.stringMatching(/Waiting up to 1s for workspace capacity \(over-budget.*expires in 3s\)/u),
          ]);

          // Verify read-only polling did not spam target.json with many request records during the wait.
          const requestsBefore = (yield* (yield* openWorkspaceTarget).get)?.requests.length ?? 0;

          // --wait 5s wakes right at the remaining 2s TTL (sleeps: 250, 500, 1000, then clamped 250 instead of 2000!).
          const createSleeps: number[] = [];
          const createdTwo = yield* local
            .create({ name: "two", cpus: 1, memoryBytes: 512 * MiB, waitMs: 5_000 })
            .pipe(
              Effect.provideService(
                WaitSleep,
                deterministicSleep((delayMs) => createSleeps.push(delayMs)),
              ),
            );
          expect(createdTwo.receipt.workspace).toMatchObject({ name: "two", state: "running" });
          expect(createSleeps).toEqual([250, 500, 1000, 250]);

          // Only 2 new requests were recorded for waitCreate (initial refusal + succeeding attempt).
          const requestsAfter = (yield* (yield* openWorkspaceTarget).get)?.requests.length ?? 0;
          expect(requestsAfter - requestsBefore).toBe(2);

          // Now test start --wait on stopped workspace "one": starts blocked by over-budget (two holds 1 CPU),
          // switches to host-pressure once two stops, then succeeds when memory frees!
          yield* local.stop({ workspace: "two" });
          available = 128 * MiB; // Below one's 512MiB claim -> host-pressure.
          events.length = 0;
          const startedOne = yield* local.start({ workspace: "one", waitMs: 5_000 }).pipe(
            Effect.provideService(
              WaitSleep,
              deterministicSleep((_delayMs, elapsedMs) => {
                if (elapsedMs >= 500) available = 2 * GiB;
              }),
            ),
          );
          expect(startedOne.receipt.workspace).toMatchObject({ name: "one", state: "running" });
          expect(events.filter((event) => event._tag === "message.info").map((event) => event.body)).toEqual([
            expect.stringContaining("host-pressure"),
          ]);

          // Verify client list has both workspaces cleanly settled with zero pendingRequests.
          const rows = yield* Effect.flatMap(workspaceClient(fixture.projectRoot), (c) => c.list);
          expect(rows.map(({ name, pendingRequests }) => ({ name, pendingRequests }))).toEqual([
            { name: "one", pendingRequests: [] },
            { name: "two", pendingRequests: [] },
          ]);
        }).pipe(fixture.provide, Effect.provide(headroom), Effect.provide(TestClock.layer())),
      );
    },
  );
});

test("withCapacityWait emits a reason-change update mid-wait and never retries an unanswered mutation", async () => {
  for (const delivery of ["unknown", "unfinished"] as const) {
    let attempts = 0;
    const error = await Effect.runPromise(
      Effect.flip(
        withCapacityWait({
          waitMs: 5_000,
          pollReady: Effect.succeed({ ready: true } as const),
          attempt: Effect.suspend(() => {
            attempts += 1;
            return Effect.fail(
              new WorkspaceAdmissionError({
                reason: "over-budget",
                message: "Unanswered admission.",
                remediation: "Check status.",
                context: {
                  receipt: {
                    requestId: "req_unanswered",
                    workspaceId: "ws_unanswered",
                    method: "create",
                    delivery,
                    next: [],
                  },
                },
              }),
            );
          }),
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
    expect(attempts).toBe(1);
    expect(error).toMatchObject({ _tag: "WorkspaceAdmissionError", reason: "over-budget" });
  }

  // Also verify mid-wait reason transition (over-budget -> host-pressure -> ready).
  let polls = 0;
  let attempts = 0;
  const sleeps: number[] = [];
  const value = await Effect.runPromise(
    withCapacityWait({
      waitMs: 5_000,
      readNextExpiry: Effect.succeed(600),
      pollReady: Effect.sync(() => {
        polls += 1;
        if (polls === 1) return { ready: false, reason: "host-pressure" as const };
        return { ready: true as const };
      }),
      attempt: Effect.suspend(() => {
        attempts += 1;
        if (attempts === 1) {
          return Effect.fail(
            new WorkspaceAdmissionError({
              reason: "over-budget",
              message: "Over budget.",
              remediation: "Wait.",
              context: {
                receipt: {
                  requestId: "req_1",
                  workspaceId: "ws_1",
                  method: "create",
                  delivery: "settled",
                  next: [],
                },
              },
            }),
          );
        }
        return Effect.succeed("ok" as const);
      }),
    }).pipe(
      Effect.provideService(
        WaitSleep,
        deterministicSleep((delayMs) => sleeps.push(delayMs)),
      ),
      Effect.provide(TestClock.layer()),
    ),
  );
  expect(value).toBe("ok");
  expect(attempts).toBe(2);
  // First sleep: 250ms (expiry at 600ms > 250ms); poll 1 clears expiry, second sleep: 500ms.
  expect(sleeps).toEqual([250, 500]);
});
