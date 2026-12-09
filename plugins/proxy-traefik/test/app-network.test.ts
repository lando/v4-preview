import { expect, test } from "bun:test";
import { AppPlan } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";

import { deferredRouter } from "../src/deferred-router.ts";
import { makeTraefikRouterService } from "../src/proxy.ts";
import type { ProxyGlobalApp } from "../src/proxy-types.ts";
import { makeHarness } from "./proxy-tls-harness.ts";

const plan = (hostnames: ReadonlyArray<string>) =>
  Schema.decodeUnknownSync(AppPlan)({
    id: "shop",
    name: "shop",
    slug: "shop",
    root: "/srv/shop",
    provider: "lando",
    services: {},
    stores: [],
    routes: hostnames.map((hostname) => ({
      hostname,
      scheme: "https",
      service: "web",
      backend: { service: "web", protocol: "http", port: 80 },
    })),
    fileSync: [],
    extensions: {},
    metadata: { resolvedAt: "2026-01-01T00:00:00Z", source: "/srv/shop/.lando.yml", runtime: 4 },
  });

const router = (globalApp: Partial<ProxyGlobalApp>) => {
  const harness = makeHarness();
  return makeTraefikRouterService({
    ...harness.dependencies,
    // Joining a network never takes the route mutation lock: a router start under that lock re-attaches apps.
    stateStore: {
      open: () => Effect.die("unused"),
      withLock: () => Effect.die("app networks must not lock"),
    },
    globalApp: { ...harness.dependencies.globalApp, ...globalApp },
  });
};

const recording = () => {
  const calls: string[] = [];
  const globalApp: Partial<ProxyGlobalApp> = {
    attachAppNetwork: (service, app, aliases) =>
      Effect.sync(() => {
        calls.push(`attach ${service} ${app.id} ${aliases.join(",")}`);
        return true;
      }),
    detachAppNetwork: (service, app) =>
      Effect.sync(() => {
        calls.push(`detach ${service} ${app.id}`);
        return true;
      }),
  };
  return { calls, globalApp };
};

test("the router answers an app's exact route hostnames on its network", async () => {
  const { calls, globalApp } = recording();
  const service = router(globalApp);
  await Effect.runPromise(
    service.attachAppNetwork?.(plan(["Shop.lndo.site", "*.shop.lndo.site", "api.shop.lndo.site"])) ??
      Effect.die("missing"),
  );
  expect(calls).toEqual(["attach traefik shop shop.lndo.site,api.shop.lndo.site"]);
});

test("an app with only wildcard routes, or leaving, takes the router off its network", async () => {
  const { calls, globalApp } = recording();
  const service = router(globalApp);
  await Effect.runPromise(service.attachAppNetwork?.(plan(["*.shop.lndo.site"])) ?? Effect.die("missing"));
  await Effect.runPromise(service.detachAppNetwork?.(plan(["shop.lndo.site"])) ?? Effect.die("missing"));
  expect(calls).toEqual(["detach traefik shop", "detach traefik shop"]);
});

test("a global app that cannot join networks is a no-op, and a failure is a router error", async () => {
  const quiet = router({});
  await Effect.runPromise(quiet.attachAppNetwork?.(plan(["shop.lndo.site"])) ?? Effect.die("missing"));
  const failing = router({ attachAppNetwork: () => Effect.fail(new Error("connect refused")) });
  const result = await Effect.runPromise(
    Effect.result(failing.attachAppNetwork?.(plan(["shop.lndo.site"])) ?? Effect.die("missing")),
  );
  expect(Result.isFailure(result) && result.failure._tag).toBe("ProxyError");
});

test("the deferred router the plugin layer installs forwards app network changes", async () => {
  const { calls, globalApp } = recording();
  const service = router(globalApp);
  const deferred = await Effect.runPromise(deferredRouter(service, Effect.succeed(service)));
  await Effect.runPromise(deferred.attachAppNetwork?.(plan(["shop.lndo.site"])) ?? Effect.die("missing"));
  await Effect.runPromise(deferred.detachAppNetwork?.(plan(["shop.lndo.site"])) ?? Effect.die("missing"));
  expect(calls).toEqual(["attach traefik shop shop.lndo.site", "detach traefik shop"]);
});
