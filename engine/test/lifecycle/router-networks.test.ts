import { describe, expect, test } from "bun:test";
import { ProxyError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  ProviderId,
  type RoutePlan,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import {
  type AppNetworkReconcile,
  EventService,
  GlobalAppService,
  type LandoEvent,
  RouterService,
  type RouterServiceShape,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRouterService } from "@lando/sdk/test";
import { DateTime, Effect, Stream } from "effect";

import { withGlobalActivationScope } from "../../src/global-app/activation-scope.ts";
import { republishRetainedRoutes, withdrawOwnerRoutes } from "../../src/lifecycle/route-withdrawal.ts";
import { reconcileRouterAppNetworks } from "../../src/lifecycle/router-networks.ts";
import { completeStartup } from "../../src/lifecycle/startup-completion.ts";
import { makeUnavailableRouter } from "../../src/subsystems/proxy/api.ts";
import { plan, web } from "../operations/start-progress-topology-support.ts";

const lando = ProviderId.make("lando");
const traefik = ServiceName.make("traefik");
const routerService = { ...web, name: traefik };
const running = (service: ServiceName) => ({
  app: plan.id,
  service,
  providerId: plan.provider,
  status: "running" as const,
  publications: { status: "unknown" as const },
  lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
  containerId: String(service),
});
const shopOwner = {
  id: AppId.make("shop"),
  ownerKey: appIdentityKey("owner", AbsolutePath.make("/srv/shop")),
};

/** A router that counts reconciles and answers with `outcome`. */
const recordingRouter = (
  outcome: Effect.Effect<AppNetworkReconcile | undefined, ProxyError> = Effect.succeed({ failed: [] }),
) => {
  const calls: string[] = [];
  const router: RouterServiceShape = {
    ...makeTestRouterService(),
    id: "traefik",
    removeRoutes: () => Effect.sync(() => void calls.push("remove routes")),
    applyRoutes: () =>
      Effect.sync(() => {
        calls.push("apply routes");
        return { app: shopOwner.id, appliedRoutes: [], authorities: [] };
      }),
    reconcileAppNetworks: Effect.sync(() => void calls.push("reconcile")).pipe(Effect.andThen(outcome)),
  };
  return { router, calls };
};

const run = <A, E>(effect: Effect.Effect<A, E, EventService | GlobalAppService>) => {
  const events: LandoEvent[] = [];
  return Effect.runPromise(
    effect.pipe(
      Effect.provideService(
        EventService,
        EventService.of({
          publish: (event) => Effect.sync(() => void events.push(event)),
          subscribe: () => Stream.die("unused subscription"),
          subscribeQueue: Effect.die("unused queue"),
          waitFor: () => Effect.never,
          subscribeWithHistory: () => Effect.never,
          waitForAny: () => Effect.never,
          query: () => Effect.succeed([]),
        }),
      ),
      Effect.provideService(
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
    ),
  ).then(() => events.flatMap((event) => (event._tag === "message.warn" ? [event] : [])));
};

describe("router app network reconcile", () => {
  test("an operation on the router's provider reconciles, and one on another provider does not", async () => {
    const { router, calls } = recordingRouter();
    await run(reconcileRouterAppNetworks(router, { owner: "shop", trigger: { provider: lando } }));
    await run(
      reconcileRouterAppNetworks(router, {
        owner: "elsewhere",
        trigger: { provider: ProviderId.make("docker") },
      }),
    );
    expect(calls).toEqual(["reconcile"]);
  });

  test("a router without app-network support or an unavailable router gets no attempt", async () => {
    const { reconcileAppNetworks: _reconcile, ...plain } = recordingRouter().router;
    await run(reconcileRouterAppNetworks(plain, { owner: "shop" }));
    const { router, calls } = recordingRouter();
    if (router.reconcileAppNetworks === undefined) throw new TypeError("recording router lacks reconcile");
    const unavailable = {
      ...makeUnavailableRouter(
        new ProxyError({ message: "No router.", proxyId: "missing", remediation: "Install one." }),
      ),
      reconcileAppNetworks: router.reconcileAppNetworks,
    };
    const warnings = await run(reconcileRouterAppNetworks(unavailable, { owner: "shop" }));
    expect(calls).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("a router that cannot read the applied apps warns instead of staying silent", async () => {
    const failure = new ProxyError({
      message: "Runtime unreachable.",
      proxyId: "traefik",
      remediation: "Start it.",
    });
    const { router } = recordingRouter(Effect.fail(failure));
    const warnings = await run(reconcileRouterAppNetworks(router, { owner: "shop" }));
    expect(warnings).toEqual([
      expect.objectContaining({
        code: "LANDO_ROUTER_APP_NETWORK_FAILED",
        remediation: "Start it.",
        context: { owner: "shop" },
      }),
    ]);
  });

  test("every refused bridge is named in one warning that points at destroying its app", async () => {
    const { router } = recordingRouter(
      Effect.succeed({
        failed: [
          { network: "lando-blog", reason: "connect refused." },
          { network: "lando-cart", reason: "not owned." },
        ],
      }),
    );
    const warnings = await run(reconcileRouterAppNetworks(router, { owner: "shop" }));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "LANDO_ROUTER_APP_NETWORK_FAILED",
      context: { owner: "shop", networks: "lando-blog,lando-cart" },
    });
    expect(warnings[0]?.remediation).toContain("`lando destroy --keep-data`");
    expect(warnings[0]?.remediation).toContain("`lando destroy --root <path> --keep-data`");
    expect(warnings[0]?.body).toContain("lando-blog: connect refused.");
    expect(warnings[0]?.body).toContain("lando-cart: not owned.");
  });

  test("a clean or skipped reconcile says nothing", async () => {
    expect(await run(reconcileRouterAppNetworks(recordingRouter().router, { owner: "shop" }))).toEqual([]);
    expect(
      await run(
        reconcileRouterAppNetworks(recordingRouter(Effect.succeed(undefined)).router, { owner: "shop" }),
      ),
    ).toEqual([]);
  });

  test("withdrawing an app's routes reconciles under that app's name", async () => {
    const { router, calls } = recordingRouter(
      Effect.succeed({ failed: [{ network: "lando-shop", reason: "refused." }] }),
    );
    const warnings = await run(
      withdrawOwnerRoutes(shopOwner).pipe(Effect.provideService(RouterService, router)),
    );
    expect(calls).toEqual(["remove routes", "reconcile"]);
    expect(warnings[0]).toMatchObject({ context: { owner: "shop", networks: "lando-shop" } });
  });

  test("republishing a selected stop's surviving routes leaves app networks alone, since applied apps did not change", async () => {
    const { router, calls } = recordingRouter();
    const retained: RoutePlan = {
      hostname: "shop.lndo.site",
      priority: 2,
      scheme: "http",
      service: web.name,
      backend: { service: web.name, protocol: "http", port: 80 },
    };
    await run(
      republishRetainedRoutes([retained], shopOwner, ["web"]).pipe(
        Effect.provideService(RouterService, router),
      ),
    );
    expect(calls).toEqual(["apply routes"]);
  });

  test("republishing a selected stop's empty route set reconciles app networks", async () => {
    const { router, calls } = recordingRouter();
    await run(
      republishRetainedRoutes([], shopOwner, ["web"]).pipe(Effect.provideService(RouterService, router)),
    );
    expect(calls).toEqual(["apply routes", "reconcile"]);
  });

  test.each([
    { services: [routerService], failed: false, reconciles: true },
    { services: [routerService], failed: true, reconciles: true },
    { services: [web], failed: false, reconciles: false },
  ])(
    "a global start or rebuild that applied the router reconciles as the global app (failed=$failed)",
    async ({ services, failed, reconciles }) => {
      const { router, calls } = recordingRouter(
        Effect.succeed({ failed: [{ network: "lando-shop", reason: "refused." }] }),
      );
      const completion = completeStartup({
        policy: "global-groups",
        operation: "rebuild",
        provider: { ...TestRuntimeProvider, inspect: (target) => Effect.succeed(running(target.service)) },
        router,
        outcome: {
          builtPlan: { ...plan, services: Object.fromEntries(services.map((s) => [s.name, s])) },
          services,
          failures: failed ? [{ names: ["mailpit"], error: new Error("apply failed") }] : [],
        },
      });
      const warnings = await run(Effect.exit(completion).pipe(withGlobalActivationScope));
      expect(calls).toEqual([...(failed ? [] : ["remove routes"]), ...(reconciles ? ["reconcile"] : [])]);
      expect(warnings).toEqual(
        reconciles
          ? [expect.objectContaining({ context: expect.objectContaining({ owner: "global" }) })]
          : [],
      );
    },
  );
});
