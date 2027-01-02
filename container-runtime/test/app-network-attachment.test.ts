import { describe, expect, test } from "bun:test";
import { AbsolutePath, AppId, ProviderId, ServiceName, landoNetworkingPlan } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Result } from "effect";

import { serviceContainerName } from "../src/container-name.ts";
import type { EngineHttpApi, EngineHttpRequest, EngineHttpResponse } from "../src/engine-api.ts";
import { containerOwnershipLabels, networkOwnershipLabels } from "../src/native-ownership.ts";
import { reconcileAppNetworks } from "../src/podman/app-network-attachment.ts";
import { bringDown } from "../src/podman/bring-down.ts";

const planFor = (id: string, services: ReadonlyArray<string>) =>
  makeExecutableAppPlanFixture({
    id: AppId.make(id),
    name: id,
    slug: id,
    root: AbsolutePath.make(`/tmp/${id}`),
    provider: ProviderId.make("docker"),
    services: Object.fromEntries(
      services.map((name) => [
        name,
        makeServicePlanFixture({
          name: ServiceName.make(name),
          type: "generic",
          provider: ProviderId.make("docker"),
          artifact: { kind: "ref", ref: "example/web:latest" },
        }),
      ]),
    ),
    networking: landoNetworkingPlan({ slug: id, serviceNames: services, sharedCrossAppNetwork: true }),
  });

const global = planFor("global", ["traefik"]);
const shop = planFor("shop", ["web"]);
const blog = planFor("blog", ["web"]);
const cart = planFor("cart", ["web"]);
const traefik = ServiceName.make("traefik");
const routerName = serviceContainerName(global, "traefik");
const ctx = { providerId: "docker", remediation: "Retry.", env: {} };

type Endpoint = {
  readonly NetworkID: string;
  readonly Aliases: ReadonlyArray<string>;
  readonly IPAddress?: string;
};
type Container = {
  readonly Id: string;
  readonly Name: string;
  readonly Labels: Readonly<Record<string, string>>;
  networks: Record<string, Endpoint>;
};

/** A small engine that keeps container network endpoints, so tests read state rather than request logs. */
const engine = (
  options: {
    readonly routerAliases?: ReadonlyArray<string>;
    readonly blogAliases?: ReadonlyArray<string>;
    readonly userNetwork?: boolean;
    readonly inspectNetworks?: unknown;
    /** Networks whose connect the engine refuses outright. */
    readonly refuse?: ReadonlyArray<string>;
    /** A network whose first inspect fails, as a transient engine error would. */
    readonly failInspectOnce?: string;
  } = {},
) => {
  const networks = new Map([
    ["lando-shop", { Id: "net-shop", Name: "lando-shop", Labels: networkOwnershipLabels(shop) }],
    ["lando-global", { Id: "net-global", Name: "lando-global", Labels: networkOwnershipLabels(global) }],
    ["lando-blog", { Id: "net-blog", Name: "lando-blog", Labels: networkOwnershipLabels(blog) }],
    ["lando-cart", { Id: "net-cart", Name: "lando-cart", Labels: networkOwnershipLabels(cart) }],
    ["user-net", { Id: "net-user", Name: "user-net", Labels: {} }],
  ]);
  const router: Container = {
    Id: "0123456789abcdef0123",
    Name: routerName,
    Labels: containerOwnershipLabels(global, "traefik"),
    networks: {
      "lando-global": { NetworkID: "net-global", Aliases: ["traefik"] },
      lando_bridge_network: { NetworkID: "net-shared", Aliases: ["traefik.global.internal"] },
      ...(options.routerAliases === undefined
        ? {}
        : {
            "lando-shop": { NetworkID: "net-shop", Aliases: options.routerAliases, IPAddress: "10.89.1.7" },
          }),
      ...(options.blogAliases === undefined
        ? {}
        : { "lando-blog": { NetworkID: "net-blog", Aliases: options.blogAliases, IPAddress: "10.89.2.7" } }),
      ...(options.userNetwork === true ? { "user-net": { NetworkID: "net-user", Aliases: [] } } : {}),
    },
  };
  const containers = new Map<string, Container>([[router.Id, router]]);
  const writes: string[] = [];
  let nextHost = 100;
  let inspectFailure = options.failInspectOnce;
  const requestedAddresses: string[] = [];
  const byRef = (ref: string) => containers.get(ref) ?? [...containers.values()].find((c) => c.Name === ref);
  const networkByRef = (ref: string) => networks.get(ref) ?? [...networks.values()].find((n) => n.Id === ref);
  const json = (status: number, body: unknown): EngineHttpResponse => ({
    status,
    body: JSON.stringify(body),
  });
  const handle = (request: EngineHttpRequest): EngineHttpResponse => {
    const path = decodeURIComponent(request.path);
    const body = (request.body ?? {}) as {
      Container?: string;
      EndpointConfig?: { Aliases?: string[]; IPAMConfig?: { IPv4Address?: string } };
    };
    let match = /^\/containers\/([^/?]+)\/json$/u.exec(path);
    if (request.method === "GET" && match?.[1] !== undefined) {
      const container = byRef(match[1]);
      return container === undefined
        ? json(404, {})
        : json(200, {
            ...container,
            Config: { Labels: container.Labels },
            NetworkSettings: { Networks: options.inspectNetworks ?? container.networks },
          });
    }
    if (request.method === "GET" && path.startsWith("/containers/json?")) {
      const filters = JSON.parse(new URLSearchParams(request.path.split("?")[1]).get("filters") ?? "{}");
      const network: string | undefined = filters.network?.[0];
      const labels: ReadonlyArray<string> = filters.label ?? [];
      return json(
        200,
        [...containers.values()]
          .filter(
            (c) => network === undefined || Object.values(c.networks).some((e) => e.NetworkID === network),
          )
          .filter((c) =>
            labels.every((label) => {
              const [key = "", value] = label.split("=");
              return value === undefined ? key in c.Labels : c.Labels[key] === value;
            }),
          )
          .map((c) => ({ Id: c.Id, Names: [`/${c.Name}`], Labels: c.Labels })),
      );
    }
    match = /^\/networks\/([^/]+)$/u.exec(path);
    if (match?.[1] !== undefined) {
      const network = networkByRef(match[1]);
      if (network === undefined) return json(404, {});
      if (request.method === "GET" && network.Name === inspectFailure) {
        inspectFailure = undefined;
        return json(500, { message: "engine busy" });
      }
      if (request.method === "GET") return json(200, network);
      const attached = [...containers.values()].some((c) =>
        Object.values(c.networks).some((e) => e.NetworkID === network.Id),
      );
      if (attached) return json(403, { message: "network has active endpoints" });
      writes.push(`delete ${network.Name}`);
      networks.delete(network.Name);
      return json(204, {});
    }
    match = /^\/networks\/([^/]+)\/(connect|disconnect)$/u.exec(path);
    if (request.method === "POST" && match?.[1] !== undefined) {
      const network = networkByRef(match[1]);
      const container = byRef(body.Container ?? "");
      if (network === undefined || container === undefined) return json(404, {});
      const attached = Object.hasOwn(container.networks, network.Name);
      writes.push(`${match[2]} ${container.Name} ${network.Name}`);
      if (match[2] === "connect") {
        if (attached) return json(403, { message: "endpoint already exists" });
        if (options.refuse?.includes(network.Name)) return json(500, { message: "connect refused" });
        if (body.EndpointConfig?.IPAMConfig !== undefined) requestedAddresses.push(network.Name);
        // Like Podman's IPAM, a plain connect gets the next free address, not the previous one.
        nextHost += 1;
        container.networks[network.Name] = {
          NetworkID: network.Id,
          Aliases: body.EndpointConfig?.Aliases ?? [],
          IPAddress: `10.89.0.${nextHost}`,
        };
        return json(200, {});
      }
      if (!attached) return json(500, { message: "container is not connected to the network" });
      delete container.networks[network.Name];
      return json(200, {});
    }
    return json(404, {});
  };
  const api = { request: (request: EngineHttpRequest) => Effect.sync(() => handle(request)) };
  return { api, router, writes, networks, containers, requestedAddresses };
};

const reconcile = (api: EngineHttpApi, apps: ReadonlyArray<typeof shop>, aliases: ReadonlyArray<string>) =>
  Effect.runPromise(reconcileAppNetworks({ api, ctx }, global, traefik, apps, aliases));

describe("app network reconcile", () => {
  test("joins every listed app's network with the same aliases", async () => {
    const fake = engine();
    await reconcile(fake.api, [shop, blog], ["shop.lndo.site", "blog.lndo.site"]);
    expect(fake.router.networks["lando-shop"]).toMatchObject({
      NetworkID: "net-shop",
      Aliases: ["shop.lndo.site", "blog.lndo.site"],
    });
    expect(fake.router.networks["lando-blog"]?.Aliases).toEqual(["shop.lndo.site", "blog.lndo.site"]);
  });

  test("never touches the router's own networks or networks Lando does not own", async () => {
    const fake = engine({ userNetwork: true });
    const before = { ...fake.router.networks };
    await reconcile(fake.api, [shop], ["shop.lndo.site"]);
    await reconcile(fake.api, [global], ["dashboard.lndo.site"]);
    expect(fake.router.networks).toEqual(before);
    expect(fake.writes).toEqual([`connect ${routerName} lando-shop`, `disconnect ${routerName} lando-shop`]);
  });

  test("an attachment that already carries the aliases is left alone", async () => {
    const fake = engine({ routerAliases: ["shop.lndo.site", "0123456789ab", routerName] });
    await reconcile(fake.api, [shop], ["shop.lndo.site"]);
    expect(fake.writes).toEqual([]);
  });

  test("changed aliases reconnect each app network once, and only those", async () => {
    const fake = engine({ routerAliases: ["shop.lndo.site"], blogAliases: ["shop.lndo.site"] });
    await reconcile(fake.api, [shop, blog], ["shop.lndo.site", "blog.lndo.site"]);
    expect(fake.writes).toEqual([
      `disconnect ${routerName} lando-shop`,
      `connect ${routerName} lando-shop`,
      `disconnect ${routerName} lando-blog`,
      `connect ${routerName} lando-blog`,
    ]);
    expect(fake.router.networks["lando-blog"]?.Aliases).toEqual(["shop.lndo.site", "blog.lndo.site"]);
  });

  test("never reconnects a bridge identified as the router's own by native ID", async () => {
    const fake = engine();
    fake.networks.set("lando-shop", {
      Id: "net-global",
      Name: "lando-shop",
      Labels: networkOwnershipLabels(shop),
    });
    await reconcile(fake.api, [shop], ["shop.lndo.site"]);
    expect(fake.writes).toEqual([]);
  });

  test("duplicate plans reconnect the same bridge only once", async () => {
    const fake = engine({ routerAliases: ["old.lndo.site"] });
    await reconcile(fake.api, [shop, shop], ["shop.lndo.site"]);
    expect(fake.writes).toEqual([`disconnect ${routerName} lando-shop`, `connect ${routerName} lando-shop`]);
  });

  test("withdrawing an alias bounds concurrent bridge ownership checks", async () => {
    const fake = engine({ userNetwork: true });
    const apps = Array.from({ length: 6 }, (_, index) => planFor(`fixture-${index}`, ["web"]));
    const aliases = ["shop.lndo.site", "blog.lndo.site"];
    const bridgeNames = apps.map((app) => `lando-${app.slug}`);
    const ownedPaths = new Set(bridgeNames.map((name) => `/networks/${name}`));
    for (const [index, app] of apps.entries()) {
      const name = `lando-${app.slug}`;
      const id = `net-fixture-${index}`;
      fake.networks.set(name, { Id: id, Name: name, Labels: networkOwnershipLabels(app) });
      fake.router.networks[name] = {
        NetworkID: id,
        Aliases: [...aliases, "withdrawn.lndo.site"],
      };
    }

    let active = 0;
    let peak = 0;
    const inspected: string[] = [];
    let activeWrites = 0;
    let peakWrites = 0;
    const api: EngineHttpApi = {
      request: (request) =>
        Effect.gen(function* () {
          if (request.method === "GET" && ownedPaths.has(request.path)) {
            inspected.push(request.path);
            active += 1;
            peak = Math.max(peak, active);
            // Let other requests start before responding without relying on elapsed time.
            yield* Effect.yieldNow;
            active -= 1;
          } else if (request.method === "POST") {
            activeWrites += 1;
            peakWrites = Math.max(peakWrites, activeWrites);
            yield* Effect.yieldNow;
            activeWrites -= 1;
          }
          return yield* fake.api.request(request);
        }),
    };

    await reconcile(api, apps, aliases);

    expect(inspected.toSorted()).toEqual([...ownedPaths].toSorted());
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    expect(peakWrites).toBe(1);
    expect(fake.writes).toEqual(
      bridgeNames.flatMap((name) => [`disconnect ${routerName} ${name}`, `connect ${routerName} ${name}`]),
    );
    for (const name of bridgeNames) {
      expect(fake.router.networks[name]?.Aliases).toEqual(aliases);
    }
  });

  test("an app network no longer listed is left; an empty list leaves them all", async () => {
    const fake = engine({ routerAliases: ["shop.lndo.site"], blogAliases: ["shop.lndo.site"] });
    await reconcile(fake.api, [shop], ["shop.lndo.site"]);
    expect(fake.router.networks["lando-blog"]).toBeUndefined();
    expect(fake.router.networks["lando-shop"]).toBeDefined();
    await reconcile(fake.api, [], []);
    expect(fake.router.networks["lando-shop"]).toBeUndefined();
    expect(Object.keys(fake.router.networks)).toEqual(["lando-global", "lando_bridge_network"]);
  });

  test("a missing app network or router container is skipped", async () => {
    const fake = engine();
    fake.networks.delete("lando-shop");
    await reconcile(fake.api, [shop, blog], ["blog.lndo.site"]);
    expect(fake.writes).toEqual([`connect ${routerName} lando-blog`]);
    const empty: EngineHttpApi = { request: () => Effect.succeed({ status: 404, body: "{}" }) };
    await reconcile(empty, [shop], ["shop.lndo.site"]);
  });

  test("a refused connect is reported, not thrown", async () => {
    const fake = engine({ refuse: ["lando-shop"] });
    const result = await Effect.runPromise(
      reconcileAppNetworks({ api: fake.api, ctx }, global, traefik, [shop], ["shop.lndo.site"]),
    );
    expect(result.failed.map(({ network }) => network)).toEqual(["lando-shop"]);
  });

  test("a refused bridge is reported while every other bridge still converges", async () => {
    // Given the router on a bridge no app needs any more, and three wanted bridges, one refused
    const fake = engine({ routerAliases: ["old.lndo.site"], refuse: ["lando-blog"] });
    // When it reconciles toward blog and cart only
    const result = await Effect.runPromise(
      reconcileAppNetworks({ api: fake.api, ctx }, global, traefik, [blog, cart], ["cart.lndo.site"]),
    );
    // Then cart is joined, shop is left, and only blog is reported
    expect(result.failed.map(({ network }) => network)).toEqual(["lando-blog"]);
    expect(result.failed[0]?.reason).toContain("connect");
    expect(fake.router.networks["lando-cart"]?.Aliases).toEqual(["cart.lndo.site"]);
    expect(fake.router.networks["lando-shop"]).toBeUndefined();
    expect(fake.router.networks["lando-blog"]).toBeUndefined();
  });

  test("a wanted bridge whose inspect fails keeps its attachment while the others converge", async () => {
    const fake = engine({
      routerAliases: ["old.lndo.site"],
      blogAliases: ["blog.lndo.site"],
      failInspectOnce: "lando-blog",
    });
    const result = await Effect.runPromise(
      reconcileAppNetworks({ api: fake.api, ctx }, global, traefik, [blog, cart], ["blog.lndo.site"]),
    );
    expect(result.failed.map(({ network }) => network)).toEqual(["lando-blog"]);
    expect(fake.writes).toEqual([`connect ${routerName} lando-cart`, `disconnect ${routerName} lando-shop`]);
    expect(fake.router.networks["lando-blog"]?.Aliases).toEqual(["blog.lndo.site"]);
  });

  test("a reconnect never asks for an address, so nothing is persisted on the router", async () => {
    // Given the router on two bridges with stale aliases and one bridge it is missing
    const fake = engine({ routerAliases: ["old.lndo.site"], blogAliases: ["old.lndo.site"] });
    // When the names change
    const result = await Effect.runPromise(
      reconcileAppNetworks({ api: fake.api, ctx }, global, traefik, [shop, blog, cart], ["shop.lndo.site"]),
    );
    // Then every join and rejoin is a plain connect, and the engine picks new addresses
    expect(result).toEqual({ failed: [] });
    expect(fake.writes.filter((write) => write.startsWith("connect"))).toHaveLength(3);
    expect(fake.requestedAddresses).toEqual([]);
    expect(fake.router.networks["lando-shop"]?.IPAddress).not.toBe("10.89.1.7");
  });

  test("missing bridges are joined before changed ones are reconnected", async () => {
    const fake = engine({ blogAliases: ["old.lndo.site"] });
    await reconcile(fake.api, [blog, shop], ["shop.lndo.site", "blog.lndo.site"]);
    expect(fake.writes).toEqual([
      `connect ${routerName} lando-shop`,
      `disconnect ${routerName} lando-blog`,
      `connect ${routerName} lando-blog`,
    ]);
  });

  test("an unreadable container inspect fails instead of reading as on no network", async () => {
    const fake = engine({ routerAliases: ["old.lndo.site"], inspectNetworks: "not a network map" });
    const result = await Effect.runPromise(
      reconcileAppNetworks({ api: fake.api, ctx }, global, traefik, [shop], ["shop.lndo.site"]).pipe(
        Effect.result,
      ),
    );
    expect(Result.isFailure(result) && result.failure._tag).toBe("ProviderUnavailableError");
    expect(fake.writes).toEqual([]);
  });

  test("only the engine's short container id is tolerated as an extra alias", async () => {
    const fake = engine({ routerAliases: ["shop.lndo.site", "0123"] });
    await reconcile(fake.api, [shop], ["shop.lndo.site"]);
    expect(fake.writes).toEqual([`disconnect ${routerName} lando-shop`, `connect ${routerName} lando-shop`]);
    expect(fake.router.networks["lando-shop"]?.Aliases).toEqual(["shop.lndo.site"]);
  });

  test("another app's container on the app network still blocks its removal", async () => {
    const fake = engine({ routerAliases: ["shop.lndo.site"] });
    fake.containers.set("blog-web", {
      Id: "blog-web",
      Name: serviceContainerName(blog, "web"),
      Labels: containerOwnershipLabels(blog, "web"),
      networks: { "lando-shop": { NetworkID: "net-shop", Aliases: ["web.blog.internal"] } },
    });
    const result = await Effect.runPromise(bringDown(shop, { ctx, api: fake.api }).pipe(Effect.result));
    expect(Result.isFailure(result)).toBe(true);
    expect(fake.containers.get("blog-web")?.networks["lando-shop"]).toBeDefined();
    expect(fake.writes).toEqual([`disconnect ${routerName} lando-shop`]);
  });

  test("deleting the app's network first disconnects the router that still answers there", async () => {
    const fake = engine({ routerAliases: ["shop.lndo.site"] });
    await Effect.runPromise(bringDown(shop, { ctx, api: fake.api }));
    expect(fake.router.networks["lando-shop"]).toBeUndefined();
    expect(fake.writes).toEqual([`disconnect ${routerName} lando-shop`, "delete lando-shop"]);
    expect(Object.keys(fake.router.networks)).toEqual(["lando-global", "lando_bridge_network"]);
  });
});
