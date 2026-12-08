import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLandoRuntime } from "@lando/core";
import { AbsolutePath, AppId, type AppPlan, type BringDownOutcome, ProviderId } from "@lando/core/schema";
import { RouterService, RuntimeProvider, RuntimeProviderRegistry } from "@lando/core/services";
import { TestRuntimeProvider } from "@lando/core/testing";
import type { BringDownOptions } from "@lando/sdk/services";
import { TestRouterService, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Effect, Layer } from "effect";

const providerId = ProviderId.make(TestRuntimeProvider.id);

const ownerKey = (root: string): string => createHash("sha256").update(`owner\0${root}`).digest("hex");

const appliedPlanAt = (root: string): AppPlan => ({
  id: AppId.make("library-applied-teardown"),
  name: "library-applied-teardown",
  slug: "library-applied-teardown",
  root: AbsolutePath.make(root),
  identity: { appRoot: AbsolutePath.make(root), ownerKey: ownerKey(root) },
  provider: providerId,
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  metadata: {
    resolvedAt: DateTime.makeUnsafe("2026-09-16T00:00:00.000Z"),
    source: "app-handle-applied-teardown.test",
    runtime: 4,
  },
  extensions: {},
});

const withEmptyAppRoot = async <A>(use: (root: string) => Promise<A>): Promise<A> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-library-applied-teardown-")));
  const original = process.cwd();
  process.chdir(root);
  try {
    return await use(root);
  } finally {
    process.chdir(original);
    await rm(root, { recursive: true, force: true });
  }
};

const makeHarness = (root: string) => {
  let appliedPlan: AppPlan | undefined = appliedPlanAt(root);
  const destroyCalls: BringDownOptions[] = [];
  const provider = RuntimeProvider.of({
    ...TestRuntimeProvider,
    appliedPlans: Effect.sync(() => (appliedPlan === undefined ? [] : [appliedPlan])),
    bringDown: (_target, options) =>
      Effect.sync((): BringDownOutcome => {
        destroyCalls.push(options);
        if (options.containers === "stop") return { kind: "stopped", containers: [] };
        if (options.removeState !== false) appliedPlan = undefined;
        return { kind: "removed", containers: [], volumesRemoved: { data: 0, cache: 0 } };
      }),
  });
  const layers = [
    Layer.succeed(RuntimeProvider, provider),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        resolveTeardownEvidence: () =>
          Effect.sync(() =>
            appliedPlan === undefined
              ? { kind: "absent" as const }
              : { kind: "applied" as const, plan: appliedPlan },
          ),
        appliedPlansFor: (root) =>
          Effect.sync(() =>
            appliedPlan !== undefined && appliedPlan.identity?.appRoot === root ? [appliedPlan] : [],
          ),
        list: Effect.succeed([providerId]),
        select: () => Effect.succeed(provider),
        resolveAppliedPlan: () => Effect.sync(() => appliedPlan),
      }),
    ),
    Layer.succeed(RouterService, RouterService.of(TestRouterService)),
  ];
  return { appliedPlan: () => appliedPlan, destroyCalls, layers };
};

describe("@lando/core applied-state App handle teardown", () => {
  test("a fresh runtime resolves missing desired config and runs stop then destroy from applied state", async () => {
    await withEmptyAppRoot(async (root) => {
      await writeFile(join(root, ".lando.yml"), "name: global\nservices: {}\n");
      const harness = makeHarness(root);

      const result = await Effect.runPromise(
        Effect.scoped(
          openLandoRuntime({ plugins: { policy: "bundled-only", layers: harness.layers } }).pipe(
            Effect.flatMap((runtime) => runtime.app()),
            Effect.flatMap((app) =>
              app
                .stop()
                .pipe(
                  Effect.flatMap((stopped) =>
                    app.destroy().pipe(Effect.map((destroyed) => ({ stopped, destroyed }))),
                  ),
                ),
            ),
          ),
        ),
      );

      expect(result.stopped.app).toBe("library-applied-teardown");
      expect(result.destroyed.app).toBe("library-applied-teardown");
      expect(harness.destroyCalls).toEqual([
        { containers: "stop" },
        { containers: "remove", volumes: false, removeState: true },
      ]);
      expect(harness.appliedPlan()).toBeUndefined();
    });
  });

  test("a caller selector mismatch remains fail-closed when desired config uses the reserved id", async () => {
    await withEmptyAppRoot(async (root) => {
      await writeFile(join(root, ".lando.yml"), "name: global\nservices: {}\n");
      const harness = makeHarness(root);

      const exit = await Effect.runPromiseExit(
        Effect.scoped(
          openLandoRuntime({ plugins: { policy: "bundled-only", layers: harness.layers } }).pipe(
            Effect.flatMap((runtime) => runtime.app({ id: "different-app", root: AbsolutePath.make(root) })),
            Effect.flatMap((app) => app.destroy()),
          ),
        ),
      );

      expect(exit._tag).toBe("Failure");
      expect(harness.destroyCalls).toEqual([]);
      expect(harness.appliedPlan()).toEqual(appliedPlanAt(root));
    });
  });
});
