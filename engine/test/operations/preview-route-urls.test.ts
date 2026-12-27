import { expect, test } from "bun:test";
import { environmentSettingsExtension } from "@lando/container-runtime/create-fingerprint";
import { ProxyError } from "@lando/sdk/errors";
import type { RoutePlan } from "@lando/sdk/schema";
import { RouterService } from "@lando/sdk/services";
import { TestRouterService } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import { appWith, makeWorld, service, web } from "./preview-world-support.ts";

const route: RoutePlan = {
  hostname: "web.test",
  scheme: "http",
  service: web.name,
  priority: 2,
  backend: { service: web.name, port: 3000, protocol: "http" },
};
const target = service("web", { routes: [{ index: 0 }] });
const url = "http://web.test:8080";
const reader = service("app", {
  environment: { SITE_URL: { _tag: "RouteText", parts: [{ service: web.name, encoding: "raw" }, "/app"] } },
  extensions: environmentSettingsExtension(["SITE_URL"]),
});
const applied = appWith(
  [
    target,
    {
      ...reader,
      extensions: { ...reader.extensions, "@lando/engine/realized-route-urls": { web: url } },
    },
  ],
  [],
  { routes: [route] },
);
const running = { ...reader, environment: { SITE_URL: `${url}/app` } };

const world = (
  status: "present" | "missing" | "unknown" | "error" | "incomplete" | "legacy" | "unavailable",
  hostname = route.hostname,
) => {
  const desired = hostname
    ? appWith([target, reader], [], { routes: [{ ...route, hostname }] })
    : appWith([web, service("app")]);
  const router = Layer.succeed(RouterService, {
    ...TestRouterService,
    setup: () => Effect.die("preview set up the router"),
    routeAuthorities: () => Effect.die("preview reread router ports"),
    observeRoutes: (_, routes, previewConfig) => {
      expect(previewConfig?.router?.enabled).toBe(true);
      if (status === "unavailable" || !hostname) return Effect.die("unexpected router observation");
      if (status === "incomplete")
        return Effect.succeed({
          previewPortsStable: true as const,
          configuredAuthorities: [],
          observation: { status: "missing" as const },
        });
      if (status === "error")
        return Effect.fail(new ProxyError({ proxyId: "test", message: "offline", remediation: "Retry." }));
      const publications = routes.map((route) => ({
        route,
        authority: { hostname: route.hostname, scheme: "http" as const, port: 8080 },
      }));
      return Effect.succeed({
        ...(status === "legacy" ? {} : { previewPortsStable: true as const }),
        configuredAuthorities: publications.map(({ authority }) => authority),
        observation:
          status === "present" || status === "legacy"
            ? { status: "present" as const, publications }
            : { status },
      });
    },
  });
  return makeWorld(desired, {
    applied,
    router,
    ...(status === "unavailable" ? { canPreview: false } : {}),
    seeds: [{ service: target }, { service: running }],
  });
};

test("an observed route settles a URL on a nonstandard port", async () => {
  const result = Result.getOrThrow(await world("present").preview({ operation: "start" }));
  expect(result.services).toContainEqual({ service: "app", action: "keep" });
});

test("a hostname the running router has yet to publish changes the setting", async () => {
  const result = Result.getOrThrow(await world("missing", "new.test").preview({ operation: "start" }));
  expect(result.services).toContainEqual({
    service: "app",
    action: "replace",
    reason: "config",
    changedSettings: ["environment.SITE_URL"],
  });
});

test.each(["unknown", "error", "incomplete", "legacy"] as const)(
  "a router reporting %s leaves the URL open",
  async (status) => {
    const result = Result.getOrThrow(await world(status, "new.test").preview({ operation: "start" }));
    expect(result.services).toContainEqual({
      service: "app",
      action: "undecided",
      otherwise: "keep",
      open: ["route-urls"],
    });
  },
);

test.each(["start", "restart", "rebuild"] as const)(
  "selected %s refuses to strand a URL reader",
  async (operation) => {
    const result = await world("missing", "new.test").preview({ operation, services: [web.name] });
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "RouteUrlBindingError", reason: "retained-consumer", consumers: ["app"] },
    });
  },
);

test("a selected reader binds the unselected target's applied hostname", async () => {
  const result = Result.getOrThrow(
    await world("present", "new.test").preview({ operation: "start", services: [reader.name] }),
  );
  expect(result.services).toEqual([{ service: "app", action: "keep" }]);
});

test.each(["unknown", "error", "incomplete", "legacy"] as const)(
  "a router reporting %s cannot prove a retained reader would lose its URL",
  async (status) => {
    const result = await world(status, "new.test").preview({ operation: "start", services: [web.name] });
    expect(result._tag).toBe("Success");
  },
);

test("withdrawing the last route would leave a reader with an old URL", async () => {
  const result = await world("missing", "").preview({ operation: "start", services: [web.name] });
  expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "retained-consumer" } });
});

test("a provider without preview support needs no router observation", async () => {
  const result = Result.getOrThrow(await world("unavailable").preview({ operation: "start" }));
  expect(result.services).toContainEqual({ service: "app", action: "unknown" });
});
