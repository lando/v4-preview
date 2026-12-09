import { describe, expect, test } from "bun:test";
import { AppPlan, ServiceName, landoNetworkingPlan } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";

import { serviceContainerName } from "../src/container-name.ts";
import type { EngineHttpApi, EngineHttpRequest, EngineHttpResponse } from "../src/engine-api.ts";
import { containerOwnershipLabels, networkOwnershipLabels } from "../src/native-ownership.ts";
import { attachAppNetwork, detachAppNetwork } from "../src/podman/app-network-attachment.ts";
import { bringDown } from "../src/podman/bring-down.ts";

const metadata = { runtime: 4, resolvedAt: "2026-10-25T00:00:00Z", source: "test" };

const planFor = (id: string, services: ReadonlyArray<string>) =>
  Schema.decodeUnknownSync(AppPlan)({
    valueModel: 1,
    id,
    name: id,
    slug: id,
    root: `/tmp/${id}`,
    provider: "docker",
    services: Object.fromEntries(
      services.map((name) => [
        name,
        {
          name,
          type: "generic",
          provider: "docker",
          artifact: { kind: "ref", ref: "example/web:latest" },
          environment: {},
          mounts: [],
          storage: [],
          endpoints: [],
          routes: [],
          dependsOn: [],
          hostAliases: [],
          extensions: {},
          metadata,
        },
      ]),
    ),
    routes: [],
    stores: [],
    fileSync: [],
    extensions: {},
    metadata,
    networking: landoNetworkingPlan({ slug: id, serviceNames: services, sharedCrossAppNetwork: true }),
  });

const global = planFor("global", ["traefik"]);
const shop = planFor("shop", ["web"]);
const traefik = ServiceName.make("traefik");
const routerName = serviceContainerName(global, "traefik");
const ctx = { providerId: "docker", remediation: "Retry.", env: {} };

type Endpoint = { readonly NetworkID: string; readonly Aliases: ReadonlyArray<string> };
type Container = {
  readonly Id: string;
  readonly Name: string;
  readonly Labels: Readonly<Record<string, string>>;
  networks: Record<string, Endpoint>;
};

/** A small engine that keeps container network endpoints, so tests read state rather than request logs. */
const engine = (
  options: { readonly routerAliases?: ReadonlyArray<string>; readonly inspectNetworks?: unknown } = {},
) => {
  const networks = new Map([
    ["lando-shop", { Id: "net-shop", Name: "lando-shop", Labels: networkOwnershipLabels(shop) }],
    ["lando-global", { Id: "net-global", Name: "lando-global", Labels: networkOwnershipLabels(global) }],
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
        : { "lando-shop": { NetworkID: "net-shop", Aliases: options.routerAliases } }),
    },
  };
  const containers = new Map<string, Container>([[router.Id, router]]);
  const writes: string[] = [];
  const byRef = (ref: string) => containers.get(ref) ?? [...containers.values()].find((c) => c.Name === ref);
  const networkByRef = (ref: string) => networks.get(ref) ?? [...networks.values()].find((n) => n.Id === ref);
  const json = (status: number, body: unknown): EngineHttpResponse => ({
    status,
    body: JSON.stringify(body),
  });
  const handle = (request: EngineHttpRequest): EngineHttpResponse => {
    const path = decodeURIComponent(request.path);
    const body = (request.body ?? {}) as { Container?: string; EndpointConfig?: { Aliases?: string[] } };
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
        container.networks[network.Name] = {
          NetworkID: network.Id,
          Aliases: body.EndpointConfig?.Aliases ?? [],
        };
        return json(200, {});
      }
      if (!attached) return json(500, { message: "container is not connected to the network" });
      delete container.networks[network.Name];
      return json(200, {});
    }
    return json(404, {});
  };
  const api: EngineHttpApi = { request: (request) => Effect.sync(() => handle(request)) };
  return { api, router, writes, networks, containers };
};

const attach = (api: EngineHttpApi, aliases: ReadonlyArray<string>, app = shop) =>
  Effect.runPromise(attachAppNetwork({ api, ctx }, global, traefik, app, aliases));
const detach = (api: EngineHttpApi, app = shop) =>
  Effect.runPromise(detachAppNetwork({ api, ctx }, global, traefik, app));

describe("app network attachment", () => {
  test("joins the router to the app's private network with exactly the requested aliases", async () => {
    const fake = engine();
    await attach(fake.api, ["shop.lndo.site", "api.shop.lndo.site"]);
    expect(fake.router.networks["lando-shop"]).toEqual({
      NetworkID: "net-shop",
      Aliases: ["shop.lndo.site", "api.shop.lndo.site"],
    });
  });

  test("never touches the router's own attachments", async () => {
    const fake = engine();
    const before = { ...fake.router.networks };
    await attach(fake.api, ["shop.lndo.site"]);
    await detach(fake.api);
    expect(fake.router.networks).toEqual(before);
    await attach(fake.api, ["dashboard.lndo.site"], global);
    expect(fake.router.networks).toEqual(before);
    expect(fake.writes).toEqual([`connect ${routerName} lando-shop`, `disconnect ${routerName} lando-shop`]);
  });

  test("an attachment that already carries the aliases is left alone", async () => {
    const fake = engine({ routerAliases: ["shop.lndo.site", "0123456789ab", routerName] });
    await attach(fake.api, ["shop.lndo.site"]);
    expect(fake.writes).toEqual([]);
  });

  test("changed aliases reconnect only the app's attachment", async () => {
    const fake = engine({ routerAliases: ["old.lndo.site"] });
    await attach(fake.api, ["shop.lndo.site"]);
    expect(fake.router.networks["lando-shop"]?.Aliases).toEqual(["shop.lndo.site"]);
    expect(fake.writes).toEqual([`disconnect ${routerName} lando-shop`, `connect ${routerName} lando-shop`]);
  });

  test("leaving an app network the router never joined does nothing", async () => {
    const fake = engine();
    await detach(fake.api);
    expect(fake.writes).toEqual([]);
  });

  test("a missing app network or router container is a no-op", async () => {
    const fake = engine();
    fake.networks.delete("lando-shop");
    await attach(fake.api, ["shop.lndo.site"]);
    expect(fake.writes).toEqual([]);
    const other = planFor("other", ["web"]);
    await attach(engine().api, ["other.lndo.site"], other);
    const empty: EngineHttpApi = { request: () => Effect.succeed({ status: 404, body: "{}" }) };
    await attach(empty, ["shop.lndo.site"]);
  });

  test("a refused connect is a typed provider failure", async () => {
    const fake = engine();
    const api: EngineHttpApi = {
      request: (request) =>
        request.path.endsWith("/connect")
          ? Effect.succeed({ status: 500, body: '{"message":"boom"}' })
          : (fake.api.request?.(request) ?? Effect.die("no api")),
    };
    const result = await Effect.runPromise(
      attachAppNetwork({ api, ctx }, global, traefik, shop, ["shop.lndo.site"]).pipe(Effect.result),
    );
    expect(Result.isFailure(result) && result.failure._tag).toBe("ProviderUnavailableError");
  });

  test("an unreadable container inspect fails instead of reading as not attached", async () => {
    const fake = engine({ routerAliases: ["old.lndo.site"], inspectNetworks: "not a network map" });
    const result = await Effect.runPromise(
      attachAppNetwork({ api: fake.api, ctx }, global, traefik, shop, ["shop.lndo.site"]).pipe(Effect.result),
    );
    expect(Result.isFailure(result) && result.failure._tag).toBe("ProviderUnavailableError");
    expect(fake.writes).toEqual([]);
  });

  test("only the engine's short container id is tolerated as an extra alias", async () => {
    const fake = engine({ routerAliases: ["shop.lndo.site", "0123"] });
    await attach(fake.api, ["shop.lndo.site"]);
    expect(fake.writes).toEqual([`disconnect ${routerName} lando-shop`, `connect ${routerName} lando-shop`]);
    expect(fake.router.networks["lando-shop"]?.Aliases).toEqual(["shop.lndo.site"]);
  });

  test("another app's container on the app network still blocks its removal", async () => {
    const fake = engine({ routerAliases: ["shop.lndo.site"] });
    const blog = planFor("blog", ["web"]);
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
