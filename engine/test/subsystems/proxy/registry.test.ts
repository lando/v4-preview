import { expect, test } from "bun:test";
import { ConfigError, GlobalAppError, ProxyError } from "@lando/sdk/errors";
import { GlobalAppService, RouterService } from "@lando/sdk/services";
import { makeTestRouterService } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import { CertificateAuthorityResolver } from "../../../src/plugins/certificate-authority-resolver.ts";
import {
  type RouterServiceRegistration,
  RouterServiceRegistry,
  layerSelected,
  makeRouterServiceRegistry,
} from "../../../src/subsystems/proxy/registry.ts";
import { makeHarness } from "../../operations/start-progress-topology-support.ts";

const first: RouterServiceRegistration = {
  id: "same",
  defaultFor: { platform: ["linux"] },
  layer: Layer.succeed(RouterService, makeTestRouterService()),
};
const last: RouterServiceRegistration = {
  id: "same",
  layer: Layer.succeed(RouterService, makeTestRouterService()),
};

test("preserves config failures during router selection", async () => {
  const error = new ConfigError({
    message: "Invalid global configuration.",
    path: "/tmp/config.yml",
    issues: [{ path: ["router", "httpPort"], message: "Invalid port." }],
    remediation: "Run `lando config validate`.",
  });
  const registry = makeRouterServiceRegistry({
    registrations: [first],
    configured: Effect.succeed(undefined),
    platform: "linux",
  });
  const result = await Effect.runPromise(
    Effect.result(registry.select().pipe(Effect.provide(Layer.effect(RouterService, Effect.fail(error))))),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") expect(result.failure).toBe(error);
});

test("raw duplicate router ids select the last explicitly and the first on platform fallback", async () => {
  const registry = makeRouterServiceRegistry({
    registrations: [first, last],
    configured: Effect.succeed(undefined),
    platform: "linux",
  });
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      return {
        explicitSelectsLast: (yield* registry.select({ explicit: "same" })) === last,
        platformSelectsFirst: (yield* registry.select()) === first,
      };
    }),
  );
  expect(result).toEqual({ explicitSelectsLast: true, platformSelectsFirst: true });
});

test("configured duplicate router id also selects the last registration", async () => {
  const registry = makeRouterServiceRegistry({
    registrations: [first, last],
    configured: Effect.succeed("same"),
    platform: "linux",
  });
  expect(await Effect.runPromise(registry.select())).toBe(last);
});

test("missing configured router id fails rather than using the platform default", async () => {
  const registry = makeRouterServiceRegistry({
    registrations: [first, last],
    configured: Effect.succeed("missing"),
    platform: "linux",
  });
  expect(await Effect.runPromise(registry.select().pipe(Effect.result))).toEqual(
    Result.fail(
      new ProxyError({
        message: "Router service missing is not installed.",
        proxyId: "missing",
        remediation: "Install a RouterService plugin or configure `defaultRouterService` to an installed id.",
      }),
    ),
  );
});

test("selected router prepare reports global coordination failure without starting the router", async () => {
  const failure = new GlobalAppError({
    operation: "paths",
    message: "The global path could not be resolved.",
    remediation: "Restore the global app path.",
  });
  const registry = makeRouterServiceRegistry({
    registrations: [
      {
        ...first,
        layer: Layer.succeed(
          RouterService,
          RouterService.of({
            ...makeTestRouterService(),
            prepare: () => Effect.die("Router started without global coordination."),
          }),
        ),
      },
    ],
    configured: Effect.succeed(first.id),
    platform: "linux",
  });
  const harness = makeHarness();
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const global = yield* GlobalAppService;
      const router = yield* RouterService.pipe(
        Effect.provide(layerSelected),
        Effect.provideService(GlobalAppService, { ...global, paths: Effect.fail(failure) }),
        Effect.provideService(RouterServiceRegistry, registry),
        Effect.provideService(CertificateAuthorityResolver, {
          resolve: Effect.die("Router prepare does not need a CA."),
        }),
      );
      if (router.prepare === undefined) return yield* Effect.die("Router prepare is missing.");
      return yield* Effect.result(router.prepare({ defaultDomain: "lndo.site" }));
    }).pipe(Effect.provide(harness.layer)),
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ProxySetupError", remediation: failure.remediation, cause: failure },
  });
});
