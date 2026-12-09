import { describe, expect, test } from "bun:test";
import { ProxyError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import {
  EventService,
  GlobalAppService,
  type LandoEvent,
  RouterService,
  type RouterServiceShape,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRouterService, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Effect, Layer, Stream } from "effect";

import { revalidateAppliedGlobalRouterStartup } from "../../src/global-app/router-admission.ts";
import { withdrawOwnerRoutes } from "../../src/lifecycle/route-withdrawal.ts";
import { answerAppHostnames } from "../../src/lifecycle/router-networks.ts";
import { makeUnavailableRouter } from "../../src/subsystems/proxy/api.ts";
import { web } from "../operations/start-progress-topology-support.ts";

const service = ServiceName.make("web");
const lando = ProviderId.make("lando");

const appPlan = (id: string, hostnames: ReadonlyArray<string>, extra: Partial<AppPlan> = {}): AppPlan => ({
  id: AppId.make(id),
  name: id,
  slug: id,
  root: AbsolutePath.make(`/srv/apps/${id}`),
  provider: lando,
  services: { [service]: { ...web, name: service } },
  routes: hostnames.map((hostname) => ({
    hostname,
    priority: 2,
    scheme: "https" as const,
    service,
    backend: { service, protocol: "http" as const, port: 8080 },
  })),
  stores: [],
  fileSync: [],
  metadata: {
    resolvedAt: DateTime.makeUnsafe("2026-05-15T00:00:00.000Z"),
    source: "router-networks.test",
    runtime: 4,
  },
  extensions: {},
  ...extra,
});

const shop = appPlan("shop", ["shop.lndo.site"]);
const blog = appPlan("blog", ["blog.lndo.site"]);
const quiet = appPlan("quiet", []);
const disabled = appPlan("disabled", ["disabled.lndo.site"], { router: { enabled: false } });

/** A router whose app-network membership is a list the test reads back. */
const recordingRouter = (fail?: ProxyError) => {
  const calls: string[] = [];
  const router: RouterServiceShape = {
    ...makeTestRouterService(),
    attachAppNetwork: (plan) =>
      fail === undefined ? Effect.sync(() => void calls.push(`attach ${plan.id}`)) : Effect.fail(fail),
    detachAppNetwork: (plan) => Effect.sync(() => void calls.push(`detach ${plan.id}`)),
  };
  return { router, calls };
};

const recordingEvents = () => {
  const events: LandoEvent[] = [];
  const service = EventService.of({
    publish: (event) => Effect.sync(() => void events.push(event)),
    subscribe: () => Stream.die("unused subscription"),
    subscribeQueue: Effect.die("unused queue"),
    waitFor: () => Effect.never,
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.never,
    query: () => Effect.succeed([]),
  });
  return {
    service,
    warnings: () => events.flatMap((event) => (event._tag === "message.warn" ? [event] : [])),
  };
};

/** Applied plans the router's provider reports, reached the way the engine finds them; `stopped` apps run nothing. */
const appliedOn = (plans: ReadonlyArray<AppPlan>, stopped: ReadonlyArray<AppPlan>) =>
  Layer.mergeAll(
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        select: () =>
          Effect.succeed({
            ...TestRuntimeProvider,
            id: lando,
            appliedPlans: Effect.succeed(plans),
            list: (filter) =>
              Effect.succeed(
                plans
                  .filter((plan) => plan.id === filter.app)
                  .flatMap((plan) =>
                    Object.values(plan.services).map((service) => ({
                      app: plan.id,
                      service: service.name,
                      providerId: lando,
                      status: stopped.some((app) => app.id === plan.id)
                        ? ("exited" as const)
                        : ("running" as const),
                      publications: { status: "unknown" as const },
                    })),
                  ),
              ),
          }),
      }),
    ),
    Layer.succeed(
      GlobalAppService,
      GlobalAppService.of({
        id: "global",
        providerId: Effect.succeed(lando),
        root: Effect.die("unused"),
        paths: Effect.die("unused"),
        ensureRoot: Effect.void,
        ensureUserLandofile: Effect.die("unused"),
        ensureRunning: () => Effect.die("unused"),
        regenerateDist: () => Effect.die("unused"),
      }),
    ),
  );

const run = <A, E>(
  effect: Effect.Effect<A, E, EventService | RuntimeProviderRegistry | GlobalAppService>,
  plans: ReadonlyArray<AppPlan>,
  stopped: ReadonlyArray<AppPlan> = [],
) => {
  const events = recordingEvents();
  return Effect.runPromise(
    effect.pipe(
      Effect.provide(appliedOn(plans, stopped)),
      Effect.provideService(EventService, events.service),
    ),
  ).then((value) => ({ value, warnings: events.warnings() }));
};

describe("router app networks", () => {
  test("publishing an app's routes attaches it and re-asserts every other routed app", async () => {
    const { router, calls } = recordingRouter();
    await run(answerAppHostnames(router, shop), [shop, blog, quiet, disabled]);
    expect(calls).toEqual(["attach shop", "attach blog"]);
  });

  test("a stopped app keeps its applied plan but never gets the router back", async () => {
    // Given A started, then stopped, while its applied plan and network remain.
    const { router, calls } = recordingRouter();
    const ownerA = { id: shop.id, ownerKey: appIdentityKey("owner", shop.root) };
    await run(answerAppHostnames(router, shop), [shop]);
    await run(
      withdrawOwnerRoutes(ownerA, shop).pipe(Effect.provideService(RouterService, router)),
      [shop],
      [shop],
    );
    // When B starts, and when the global router restarts.
    await run(answerAppHostnames(router, blog), [shop, blog], [shop]);
    const globalPlan = {
      services: { [ServiceName.make("traefik")]: { ...web, name: ServiceName.make("traefik") } },
    };
    await run(
      revalidateAppliedGlobalRouterStartup(globalPlan).pipe(
        Effect.provideService(RouterService, { ...router, id: "traefik" }),
      ),
      [shop, blog],
      [shop],
    );
    // Then the router rejoins only B.
    expect(calls).toEqual(["attach shop", "detach shop", "attach blog", "attach blog"]);
  });

  test("a start that drops every route of a named app takes the router off its network", async () => {
    const { router, calls } = recordingRouter();
    await run(answerAppHostnames(router, appPlan("shop", []), undefined, shop), []);
    await run(answerAppHostnames(router, appPlan("quiet", []), undefined, quiet), []);
    await run(
      answerAppHostnames(router, appPlan("wild", []), undefined, appPlan("wild", ["*.wild.lndo.site"])),
      [],
    );
    expect(calls).toEqual(["detach shop"]);
  });

  test("an app whose routes are all wildcards leaves the network instead", async () => {
    const { router, calls } = recordingRouter();
    await run(answerAppHostnames(router, appPlan("wild", ["*.wild.lndo.site"])), []);
    expect(calls).toEqual(["detach wild"]);
  });

  test("a route-free or router-disabled app never touches the router", async () => {
    const { router, calls } = recordingRouter();
    await run(answerAppHostnames(router, quiet), [blog]);
    await run(answerAppHostnames(router, disabled), [blog]);
    expect(calls).toEqual([]);
  });

  test("a router without app-network support or an unavailable router gets no attempt", async () => {
    const { attachAppNetwork: _attach, detachAppNetwork: _detach, ...plain } = recordingRouter().router;
    await run(answerAppHostnames(plain, shop), [blog]);
    const { router, calls } = recordingRouter();
    if (router.attachAppNetwork === undefined || router.detachAppNetwork === undefined)
      throw new TypeError("recording router lacks app network operations");
    const unavailable = {
      ...makeUnavailableRouter(
        new ProxyError({ message: "No router.", proxyId: "missing", remediation: "Install one." }),
      ),
      attachAppNetwork: router.attachAppNetwork,
      detachAppNetwork: router.detachAppNetwork,
    };
    const { warnings } = await run(answerAppHostnames(unavailable, shop), [blog]);
    expect(calls).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("a failed attachment warns and does not fail the start", async () => {
    const failure = new ProxyError({
      message: "connect refused.",
      proxyId: "traefik",
      remediation: "Fix it.",
    });
    const { router } = recordingRouter(failure);
    const { warnings } = await run(answerAppHostnames(router, shop), []);
    expect(warnings).toEqual([
      expect.objectContaining({
        code: "LANDO_ROUTER_APP_NETWORK_FAILED",
        remediation: "Fix it.",
        context: { owner: "shop" },
      }),
    ]);
  });

  test("withdrawing routes with the app's plan leaves its network after the routes are gone", async () => {
    const { router, calls } = recordingRouter();
    const owner = { id: shop.id, ownerKey: appIdentityKey("owner", shop.root) };
    const removing: RouterServiceShape = {
      ...router,
      removeRoutes: () => Effect.sync(() => void calls.push("remove routes")),
    };
    await run(withdrawOwnerRoutes(owner, shop).pipe(Effect.provideService(RouterService, removing)), []);
    await run(withdrawOwnerRoutes(owner).pipe(Effect.provideService(RouterService, removing)), []);
    expect(calls).toEqual(["remove routes", "detach shop", "remove routes"]);
  });

  test("a started or rebuilt router re-attaches every applied routed app", async () => {
    const { router, calls } = recordingRouter();
    const globalPlan = {
      services: { [ServiceName.make("traefik")]: { ...web, name: ServiceName.make("traefik") } },
    };
    await run(
      revalidateAppliedGlobalRouterStartup(globalPlan).pipe(
        Effect.provideService(RouterService, { ...router, id: "traefik" }),
      ),
      [shop, blog, quiet],
    );
    expect(calls).toEqual(["attach shop", "attach blog"]);
  });
});
