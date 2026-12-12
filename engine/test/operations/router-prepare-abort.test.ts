import { expect, test } from "bun:test";
import type { AppPlan } from "@lando/sdk/schema";
import { RouterService } from "@lando/sdk/services";
import { TestRouterService, makeAppPlanFixture } from "@lando/sdk/test";
import { Deferred, Effect, Fiber } from "effect";
import { startApp } from "../../src/operations/start.ts";
import { startGlobalTreeId } from "../../src/operations/start-progress.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

test("abort cancels a pending router start within global-start progress", async () => {
  const routed: AppPlan = makeAppPlanFixture({
    ...plan,
    requires: { globalServices: [TestRouterService.id] },
    routes: [
      {
        hostname: "web.test-start.lndo.site",
        priority: 2,
        scheme: "http",
        service: web.name,
        endpoint: 3000,
        backend: { service: web.name, protocol: "http", port: 3000 },
      },
    ],
    primaryService: plan.primaryService,
  });
  const harness = makeHarness({ plannedApp: routed });
  const abort = new AbortController();
  const entered = Effect.runSync(Deferred.make<void>());
  const cancelled = Effect.runSync(Deferred.make<void>());
  const router = RouterService.of({
    ...TestRouterService,
    prepare: () =>
      Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(Deferred.succeed(cancelled, undefined)),
      ),
  });

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        startApp(
          { signal: abort.signal },
          { plan: routed, root: routed.root, app: { kind: "user", id: routed.id, root: routed.root } },
        ).pipe(Effect.provideService(RouterService, router), Effect.provide(harness.layer)),
      );
      yield* Deferred.await(entered);
      const parentId = startGlobalTreeId(routed.id);
      const openedBeforeAbort = byTag(harness.events, "task.tree.start").some(
        (event) => event.parentId === parentId,
      );
      abort.abort();
      yield* Deferred.await(cancelled);
      const exit = yield* Fiber.await(fiber);
      return {
        openedBeforeAbort,
        settled: byTag(harness.events, "task.tree.complete").find((event) => event.parentId === parentId)
          ?.failed,
        outcome: exit._tag,
      };
    }).pipe(Effect.timeout("3 seconds")),
  );
  expect(result).toEqual({ openedBeforeAbort: true, settled: 1, outcome: "Failure" });
});
