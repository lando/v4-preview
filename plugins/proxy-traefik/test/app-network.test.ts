import { expect, test } from "bun:test";
import type { PluginStateStore } from "@lando/sdk/plugins";
import { Deferred, Effect, Fiber, Result, Semaphore } from "effect";

import { deferredRouter } from "../src/deferred-router.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import type { ProxyGlobalApp } from "../src/proxy-types.ts";
import { routeReloadLockKey } from "../src/route-reload-state.ts";
import { makeHarness } from "./proxy-tls-harness.ts";

const clean = { failed: [] };

/** A router whose route mutation lock is a real one-permit lock that records when it is held. */
const router = (globalApp: Partial<ProxyGlobalApp>) => {
  const harness = makeHarness();
  const events: string[] = [];
  const lock = Semaphore.makeUnsafe(1);
  const stateStore: PluginStateStore = {
    open: () => Effect.die("unused"),
    withLock: (key, body) =>
      lock.withPermits(1)(
        Effect.sync(() => void events.push(`lock ${key === routeReloadLockKey() ? "router" : key}`)).pipe(
          Effect.andThen(body),
          Effect.ensuring(Effect.sync(() => void events.push("unlock"))),
        ),
      ),
  };
  const service = makeTraefikRouterService({
    ...harness.dependencies,
    stateStore,
    globalApp: { ...harness.dependencies.globalApp, ...globalApp },
  });
  return { service, events };
};

test("the router asks the global app for its traefik service under its mutation lock", async () => {
  const calls: string[] = [];
  const { service, events } = router({
    reconcileAppNetworks: (name) =>
      Effect.sync(() => {
        calls.push(`reconcile ${name}`);
        return clean;
      }),
  });
  const result = await Effect.runPromise(service.reconcileAppNetworks ?? Effect.die("missing"));
  expect(result).toEqual(clean);
  expect(calls).toEqual(["reconcile traefik"]);
  expect(events).toEqual(["lock router", "unlock"]);
});

test("interleaved reconciles each read the applied apps inside the lock, so the newest picture lands last", async () => {
  // Given applied apps that change while the first reconcile holds the lock
  let applied = ["shop"];
  const landed: string[] = [];
  const gate = Deferred.makeUnsafe<void>();
  const started = Deferred.makeUnsafe<void>();
  let first = true;
  const { service } = router({
    reconcileAppNetworks: () =>
      Effect.gen(function* () {
        const seen = applied.join(",");
        if (first) {
          first = false;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(gate);
        }
        landed.push(seen);
        return clean;
      }),
  });
  const reconcile = service.reconcileAppNetworks ?? Effect.die("missing");

  // When a second app is applied and reconciles while the first reconcile is still applying
  const one = Effect.runFork(reconcile);
  await Effect.runPromise(Deferred.await(started));
  applied = ["shop", "blog"];
  const two = Effect.runFork(reconcile);
  await Effect.runPromise(Deferred.succeed(gate, undefined));
  await Effect.runPromise(Fiber.join(one));
  await Effect.runPromise(Fiber.join(two));

  // Then the second read happens after the first apply, and the final membership includes both apps
  expect(landed).toEqual(["shop", "shop,blog"]);
});

test("a global app that cannot join networks is a no-op, and a failure is a router error", async () => {
  const quiet = router({}).service;
  expect(await Effect.runPromise(quiet.reconcileAppNetworks ?? Effect.die("missing"))).toBeUndefined();
  const failing = router({
    reconcileAppNetworks: () => Effect.fail(new Error("runtime unreachable")),
  }).service;
  const result = await Effect.runPromise(
    Effect.result(failing.reconcileAppNetworks ?? Effect.die("missing")),
  );
  expect(Result.isFailure(result) && result.failure._tag).toBe("ProxyError");
});

test("the deferred router the plugin layer installs forwards the reconcile", async () => {
  const calls: string[] = [];
  const { service } = router({
    reconcileAppNetworks: (name) =>
      Effect.sync(() => {
        calls.push(`reconcile ${name}`);
        return clean;
      }),
  });
  const deferred = await Effect.runPromise(deferredRouter(service, Effect.succeed(service)));
  await Effect.runPromise(deferred.reconcileAppNetworks ?? Effect.die("missing"));
  expect(calls).toEqual(["reconcile traefik"]);
});
