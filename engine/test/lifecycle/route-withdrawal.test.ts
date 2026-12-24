import { expect, test } from "bun:test";
import { ProxyApplyError, ProxyError } from "@lando/sdk/errors";
import { AppId, type RoutePlan, ServiceName, appIdentityKey } from "@lando/sdk/schema";
import { EventService, type LandoEvent, RouterService, type RouterServiceShape } from "@lando/sdk/services";
import { makeTestRouterService } from "@lando/sdk/test";
import { Effect, Result, Stream } from "effect";
import {
  partitionServableRetainedRoutes,
  republishRetainedRoutes,
  withdrawOwnerRoutes,
} from "../../src/lifecycle/route-withdrawal.ts";
import { makeUnavailableRouter } from "../../src/subsystems/proxy/api.ts";

const owner = {
  id: AppId.make("demo"),
  kind: "user" as const,
  ownerKey: appIdentityKey("owner", "/apps/demo"),
};
const reason = new ProxyError({
  message: "Router service missing is not installed.",
  proxyId: "missing",
  remediation: "Install a RouterService plugin or configure `defaultRouterService` to an installed id.",
});
const route = (hostname: string, scheme: RoutePlan["scheme"], service = "web"): RoutePlan => {
  const name = ServiceName.make(service);
  return {
    hostname,
    priority: 2,
    scheme,
    service: name,
    backend: { service: name, protocol: "http", port: 80 },
  };
};
const recordingEventService = () => {
  const events: LandoEvent[] = [];
  return {
    events,
    service: EventService.of({
      publish: (event) => Effect.sync(() => void events.push(event)),
      subscribe: () => Stream.die("unused subscription"),
      subscribeQueue: Effect.die("unused queue"),
      waitFor: () => Effect.never,
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.never,
      query: () => Effect.succeed([]),
    }),
  };
};

const withdraw = (router: RouterServiceShape | undefined) => {
  const { events, service } = recordingEventService();
  const effect = withdrawOwnerRoutes(owner).pipe(Effect.provideService(EventService, service));
  return Effect.runPromise(
    (router === undefined ? effect : effect.pipe(Effect.provideService(RouterService, router))).pipe(
      Effect.result,
      Effect.map((result) => ({
        result,
        warnings: events.flatMap((e) => (e._tag === "message.warn" ? [e] : [])),
      })),
    ),
  );
};

test("an unavailable router with no installed router skips withdrawal with a warning naming the reason", async () => {
  // Given / When
  const { result, warnings } = await withdraw(makeUnavailableRouter(reason));

  // Then
  expect(result).toEqual(
    Result.succeed({ kind: "skipped", reason: `${reason.message} ${reason.remediation}` }),
  );
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({
    code: "LANDO_ROUTES_NOT_WITHDRAWN",
    context: { owner: String(owner.id), cause: "no-router" },
    body: `Routes for ${owner.id} were not withdrawn because no router is available. ${reason.message}`,
    remediation: reason.remediation,
  });
});

test("partition keeps selected services verbatim while filtering retained legacy HTTPS routes", () => {
  // Given a selected service with a legacy HTTPS route and retained sibling routes.
  const selected = route("*.selected.localhost", "https", "web");
  const retainedHttps = route("*.localhost", "https", "sibling");
  const retainedBoth = route("api-*.localhost", "both", "sibling");
  const retainedHttp = route("*.localhost", "http", "sibling");

  // When
  const { servable, omitted } = partitionServableRetainedRoutes(
    [selected, retainedHttps, retainedBoth, retainedHttp],
    new Set(["web"]),
  );

  // Then: the selected route stays verbatim and only retained legacy HTTPS legs are omitted.
  expect(servable).toEqual([selected, { ...retainedBoth, scheme: "http" }, retainedHttp]);
  expect(omitted).toEqual([retainedHttps, retainedBoth]);
});

test("a runtime without a router service warns when selected stop cannot republish routes", async () => {
  const { events, service } = recordingEventService();
  await Effect.runPromise(
    republishRetainedRoutes([], owner, ["web"]).pipe(Effect.provideService(EventService, service)),
  );
  expect(events.flatMap((event) => (event._tag === "message.warn" ? [event] : []))).toEqual([
    expect.objectContaining({
      code: "LANDO_ROUTES_NOT_REPUBLISHED",
      body: expect.stringContaining("were not updated after stopping web because no router is available"),
      context: { owner: String(owner.id), stopped: "web" },
    }),
  ]);
});

test("selected teardown omits legacy HTTPS routes no certificate can cover and warns instead of failing", async () => {
  // Given: legacy applied routes include an exact localhost host, an https-only unmappable route,
  // a both-scheme unmappable route, and an HTTP wildcard over the same single-label domain.
  const routes = [
    route("app.localhost", "https"),
    route("*.localhost", "https"),
    route("api-*.localhost", "both"),
    route("*.localhost", "http"),
  ];
  const router = makeTestRouterService();
  const { events, service } = recordingEventService();

  // When: selected teardown republishes the retained routes through the installed router.
  await Effect.runPromise(
    republishRetainedRoutes(routes, owner, ["web"]).pipe(
      Effect.provideService(RouterService, router),
      Effect.provideService(EventService, service),
    ),
  );

  // Then: coverable routes survive, the both-scheme route keeps its HTTP leg, and the warning
  // names the omitted HTTPS hostnames.
  expect(await Effect.runPromise(router.readRoutes(owner))).toEqual([
    route("app.localhost", "https"),
    route("api-*.localhost", "http"),
    route("*.localhost", "http"),
  ]);
  expect(events.flatMap((event) => (event._tag === "message.warn" ? [event] : []))).toEqual([
    expect.objectContaining({
      code: "LANDO_ROUTES_NOT_REPUBLISHED",
      context: { owner: String(owner.id), stopped: "web" },
      body: expect.stringContaining("*.localhost, api-*.localhost"),
      remediation: expect.stringContaining("scheme: http"),
    }),
  ]);
});

test("selected teardown never warns about omitted legacy HTTPS routes when republishing fails", async () => {
  // Given: retained routes include an uncoverable HTTPS leg and the router rejects the apply.
  const failure = new ProxyApplyError({
    message: "routes failed to apply",
    proxyId: "test",
    app: String(owner.id),
    remediation: "Repair the router.",
  });
  const router = RouterService.of({
    ...makeTestRouterService(),
    applyRoutes: () => Effect.fail(failure),
  });
  const { events, service } = recordingEventService();

  // When
  const result = await Effect.runPromise(
    republishRetainedRoutes([route("*.localhost", "https")], owner, ["web"]).pipe(
      Effect.provideService(RouterService, router),
      Effect.provideService(EventService, service),
      Effect.result,
    ),
  );

  // Then: the failure propagates and no warning claims the routes were omitted.
  expect(result).toEqual(Result.fail(failure));
  expect(events.flatMap((event) => (event._tag === "message.warn" ? [event] : []))).toEqual([]);
});

test("selected teardown reconciles app networks when omitted legacy HTTPS routes leave nothing to serve", async () => {
  // Given: every retained route is an uncoverable HTTPS leg.
  const calls: string[] = [];
  const applied: Array<ReadonlyArray<RoutePlan>> = [];
  const base = makeTestRouterService();
  const router = RouterService.of({
    ...base,
    applyRoutes: (next, target) =>
      Effect.sync(() => {
        calls.push("apply");
        applied.push(next);
      }).pipe(Effect.andThen(base.applyRoutes(next, target))),
    reconcileAppNetworks: Effect.sync(() => {
      calls.push("reconcile");
      return { failed: [] };
    }),
  });
  const { events, service } = recordingEventService();

  // When
  await Effect.runPromise(
    republishRetainedRoutes([route("*.localhost", "https")], owner, ["web"]).pipe(
      Effect.provideService(RouterService, router),
      Effect.provideService(EventService, service),
    ),
  );

  // Then: the empty route set publishes before network reconciliation, and the warning names the omission.
  expect(calls).toEqual(["apply", "reconcile"]);
  expect(applied).toEqual([[]]);
  expect(events.flatMap((event) => (event._tag === "message.warn" ? [event] : []))).toEqual([
    expect.objectContaining({
      code: "LANDO_ROUTES_NOT_REPUBLISHED",
      context: { owner: String(owner.id), stopped: "web" },
      body: expect.stringContaining("*.localhost"),
    }),
  ]);
});

test("a runtime without a router service skips withdrawal with a warning", async () => {
  const { result, warnings } = await withdraw(undefined);

  expect(result).toEqual(
    Result.succeed({ kind: "skipped", reason: "No router service is available in this runtime." }),
  );
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({
    code: "LANDO_ROUTES_NOT_WITHDRAWN",
    context: { owner: String(owner.id), cause: "no-router" },
    body: `Routes for ${owner.id} were not withdrawn because no router is available. No router service is available in this runtime.`,
  });
  expect(warnings[0]).not.toHaveProperty("remediation");
});

test.each([false, true])(
  "an installed router withdraws routes and keeps its failure fatal (fails: %s)",
  async (fails) => {
    // Given: an installed router whose withdrawal may fail.
    const failure = new ProxyError({
      message: "route removal failed",
      proxyId: "test",
      remediation: "Retry.",
    });
    const removed: unknown[] = [];
    const router = RouterService.of({
      ...makeTestRouterService(),
      removeRoutes: (target) =>
        Effect.sync(() => void removed.push(target)).pipe(
          Effect.andThen(fails ? Effect.fail(failure) : Effect.void),
        ),
    });

    // When
    const { result, warnings } = await withdraw(router);

    // Then: success proves withdrawal; failure propagates and never degrades to a warning.
    expect(removed).toEqual([owner]);
    expect(result).toEqual(fails ? Result.fail(failure) : Result.succeed({ kind: "withdrawn" }));
    expect(warnings).toEqual([]);
  },
);

test("an unavailable router that withdraws through the installed routers proves cleanup without a warning", async () => {
  // Given: no selectable router, but the installed routers withdraw the owner's routes.
  const withdrawn: unknown[] = [];
  const router = makeUnavailableRouter(reason, (target) => Effect.sync(() => void withdrawn.push(target)));

  // When
  const { result, warnings } = await withdraw(router);

  // Then
  expect(withdrawn).toEqual([owner]);
  expect(result).toEqual(Result.succeed({ kind: "withdrawn" }));
  expect(warnings).toEqual([]);
});

test("an unavailable router whose installed routers fail to withdraw skips and reports that failure", async () => {
  // Given: no selectable router, and an installed router that cannot withdraw.
  const failure = new ProxyError({
    message: "route removal failed",
    proxyId: "alpha",
    remediation: "Retry.",
  });
  const router = makeUnavailableRouter(reason, () => Effect.fail(failure));

  // When
  const { result, warnings } = await withdraw(router);

  // Then: teardown continues without claiming cleanup, and names the installed router's failure
  // instead of the selection reason.
  const detail = `${failure.message} ${failure.remediation}`;
  expect(result).toEqual(Result.succeed({ kind: "skipped", reason: detail }));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toMatchObject({
    code: "LANDO_ROUTES_NOT_WITHDRAWN",
    context: { owner: String(owner.id), cause: "router-failed" },
    remediation: failure.remediation,
  });
  expect(warnings[0]?.body).toContain("an installed router could not remove them");
  expect(warnings[0]?.body).toContain(failure.message);
  expect(warnings[0]?.body).not.toContain(reason.message);
});
