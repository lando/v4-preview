import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { type AppPlan, PortablePath, serviceAppMount } from "@lando/sdk/schema";
import { TestFileSyncEngine, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";

import type { ResolvedAppTarget } from "../../src/landofile/app-resolution.ts";
import { destroyAppForTarget } from "../../src/operations/destroy.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { stopAppForTarget } from "../../src/operations/stop.ts";
import { makeHarness, plan, runStart, web } from "./start-progress-topology-support.ts";

const app = { kind: "user" as const, id: plan.id, root: plan.root };
const planned: AppPlan = makeAppPlanFixture({
  ...plan,
  services: {
    [web.name]: makeServicePlanFixture({
      ...web,
      mounts: [
        {
          type: "bind",
          role: "app",
          source: plan.root,
          target: PortablePath.make("/app"),
          readOnly: false,
          realization: "accelerated",
          excludes: [],
          includes: [],
          mountKey: "app-mount",
        },
      ],
    }),
  },
  fileSync: [
    {
      engineId: "mutagen",
      session: {
        app,
        service: web.name,
        mountKey: "app-mount",
        source: plan.root,
        target: { _tag: "volume", name: "test-start-web-app-mount", path: PortablePath.make("/app") },
        mode: "two-way-safe",
        excludes: [".git"],
      },
    },
  ],
  primaryService: plan.primaryService,
});
const target = { plan: planned, root: planned.root, app };
const ordinary: AppPlan = makeAppPlanFixture({
  ...plan,
  services: {
    [web.name]: makeServicePlanFixture({
      ...web,
      mounts: [
        {
          type: "bind",
          role: "app",
          source: plan.root,
          target: PortablePath.make("/app"),
          readOnly: false,
          realization: "passthrough",
        },
      ],
    }),
  },
  primaryService: plan.primaryService,
});
type LifecycleOperation = ReturnType<
  typeof stopAppForTarget | typeof destroyAppForTarget | typeof restartApp | typeof rebuildApp
>;
const operations: ReadonlyArray<{
  readonly name: string;
  readonly run: (
    target: ResolvedAppTarget,
  ) => Effect.Effect<void, Effect.Error<LifecycleOperation>, Effect.Services<LifecycleOperation>>;
  readonly applies: number;
  readonly removeState: boolean;
}> = [
  {
    name: "stop",
    run: (target) => Effect.asVoid(stopAppForTarget({}, target)),
    applies: 1,
    removeState: false,
  },
  {
    name: "destroy",
    run: (target) => Effect.asVoid(destroyAppForTarget({ volumes: true }, target)),
    applies: 1,
    removeState: true,
  },
  { name: "restart", run: (target) => Effect.asVoid(restartApp({}, target)), applies: 2, removeState: false },
  { name: "rebuild", run: (target) => Effect.asVoid(rebuildApp({}, target)), applies: 2, removeState: false },
];

for (const operation of operations) {
  for (const available of [false, true]) {
    test(`${operation.name} succeeds for ordinary mounts without provider sync hooks (adapter available: ${available})`, async () => {
      // Given: an ordinary plan and a provider that can only apply ordinary mounts.
      const applied: AppPlan[] = [];
      const destroyed: boolean[] = [];
      const harness = makeHarness({
        plannedApp: ordinary,
        providerCanPrepareFileSync: false,
        providerCanInspectFileSync: false,
        fileSync: {
          ...TestFileSyncEngine,
          id: "mutagen",
          isAvailable: Effect.succeed(available),
          listSessions: () => Effect.die("Ordinary providers must not inspect sync sessions"),
        },
        onApply: (next) => applied.push(next),
        onDestroy: (_target, options) => destroyed.push(options?.removeState === true),
      });
      try {
        await runStart(harness, ordinary);
        expect(applied[0]?.fileSync).toEqual([]);

        // When: a later lifecycle operation uses the ordinary desired plan.
        await Effect.runPromise(
          operation.run({ ...target, plan: ordinary }).pipe(Effect.provide(harness.layer)),
        );

        // Then: provider teardown runs, and any subsequent start still applies ordinary mounts.
        expect(destroyed).toEqual([operation.removeState]);
        expect(applied).toHaveLength(operation.applies);
        for (const next of applied) {
          expect(next.fileSync).toEqual([]);
          const service = next.services[web.name];
          if (service === undefined) throw new TypeError("Missing applied web service");
          expect(serviceAppMount(service)?.realization).toBe("passthrough");
        }
      } finally {
        rmSync(harness.userDataRoot, { recursive: true, force: true });
      }
    });
  }
}

for (const operation of operations.slice(0, 2)) {
  test(`${operation.name} still refuses an acceleration-capable provider without inspection`, async () => {
    // Given: this provider can prepare accelerated targets but cannot verify their applied state.
    let destroys = 0;
    const harness = makeHarness({
      plannedApp: planned,
      providerCanPrepareFileSync: true,
      providerCanInspectFileSync: false,
      onDestroy: () => destroys++,
    });
    try {
      // When: teardown is attempted without trustworthy applied-state evidence.
      const result = await Effect.runPromise(
        operation.run(target).pipe(Effect.result, Effect.provide(harness.layer)),
      );

      // Then: fail closed before touching the provider.
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") expect(result.failure._tag).toBe("FileSyncStopError");
      expect(destroys).toBe(0);
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  });
}

test.each([false, true])(
  "accelerated start fails closed without provider sync hooks (adapter available: %s)",
  async (available) => {
    const calls: string[] = [];
    const harness = makeHarness({
      plannedApp: planned,
      providerCanPrepareFileSync: false,
      providerCanInspectFileSync: false,
      fileSync: {
        ...TestFileSyncEngine,
        id: "mutagen",
        isAvailable: Effect.succeed(available),
        listSessions: () => Effect.die("Unsupported providers must not inspect sync sessions"),
      },
      onApply: () => calls.push("apply"),
      onDestroy: () => calls.push("destroy"),
      onStop: () => {
        calls.push("stop");
      },
      onPrepareFileSync: () => {
        calls.push("prepare");
      },
    });
    try {
      const result = await Effect.runPromise(
        startApp({}, target).pipe(Effect.result, Effect.provide(harness.layer)),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "FileSyncStartError", engineId: "mutagen" },
      });
      expect(calls).toEqual([]);
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);
