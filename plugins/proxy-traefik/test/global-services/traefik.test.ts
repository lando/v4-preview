import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { GlobalConfig, ROUTE_PRIORITY_MAX, ServiceConfig } from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

import { TRAEFIK_DASHBOARD_PRIORITY, renderTraefikDashboardConfig } from "../../src/dashboard.ts";
import traefikGlobalService, {
  TRAEFIK_DYNAMIC_CONFIG_DIR,
  TRAEFIK_IMAGE,
  buildTraefikServiceConfig,
  resolveTraefikPublishPorts,
} from "../../src/global-services/traefik.ts";
import { acquisitionStateFile } from "../../src/proxy-paths.ts";

const decodeConfig = async (): Promise<ServiceConfig> => {
  const value = await Effect.runPromise(traefikGlobalService);
  return Schema.decodeUnknownSync(Schema.toType(ServiceConfig))(value);
};

const commandText = (config: ServiceConfig): string =>
  typeof config.command === "string" ? config.command : (config.command?.join("\n") ?? "");

describe("traefik global service ServiceConfig", () => {
  test("default export is an Effect producing a valid ServiceConfig", async () => {
    const config = await decodeConfig();
    expect(config.api).toBe(4);
    expect(config.type).toBe("compose");
  });

  test("uses a pinned Traefik v3 image", async () => {
    const config = await decodeConfig();
    expect(config.image).toBe(TRAEFIK_IMAGE);
    expect(TRAEFIK_IMAGE).toMatch(/^traefik:v3\.\d+$/);
  });

  test("opts out of the per-app source mount", async () => {
    const config = await decodeConfig();
    expect(config.appMount).toBe(false);
  });

  test("opts out of generated app routes when building the router service", () => {
    // Given
    const ports = { http: 8080, https: 8443, advertised: { http: 8080, https: 8443 } };
    // When
    const config = buildTraefikServiceConfig(ports);
    // Then
    expect(config.routes).toEqual([]);
  });

  test("publishes rootless-safe loopback ingress endpoints", async () => {
    const config = await decodeConfig();
    const published = (config.endpoints ?? []).filter((endpoint) => endpoint.kind === "published");
    expect(published).toHaveLength(2);
    expect(published[0]).toMatchObject({
      kind: "published",
      name: "web",
      protocol: "http",
      port: 80,
      publication: { bindAddress: "127.0.0.1" },
    });
    expect(published[1]).toMatchObject({
      kind: "published",
      name: "websecure",
      protocol: "https",
      port: 443,
      publication: { bindAddress: "127.0.0.1" },
    });
    expect(config.ports).toEqual([{ protocol: "tcp", target: 8080 }]);
  });

  test("mounts the durable route configuration into the file provider directory", async () => {
    const config = await decodeConfig();
    expect(config.mounts).toEqual([
      {
        type: "bind",
        source: "./proxy-traefik/dynamic",
        target: TRAEFIK_DYNAMIC_CONFIG_DIR,
        readOnly: false,
      },
    ]);
  });

  test("enables the file provider and dashboard via static flags", async () => {
    const config = await decodeConfig();
    const text = commandText(config);
    expect(text).toContain(`--providers.file.directory=${TRAEFIK_DYNAMIC_CONFIG_DIR}`);
    expect(text).toContain("--providers.file.watch=true");
    expect(text).toContain("--api.dashboard=true");
    expect(text).toContain("--entrypoints.web.address=:80");
    expect(text).toContain("--entrypoints.websecure.address=:443");
    expect(text).toContain("--entrypoints.traefik.address=:8080");
    // Routing must NOT depend on the provider-specific Docker provider.
    expect(text).not.toContain("--providers.docker");
  });

  test("starts without overwriting router-owned dashboard configuration", async () => {
    const config = await decodeConfig();
    const text = commandText(config);
    expect(text).not.toContain("dashboard.yml");
    expect(text).not.toContain("Host(");
    expect(text).toContain(TRAEFIK_DYNAMIC_CONFIG_DIR);
    expect(text).toContain("exec traefik");
  });

  test("pins both domain-derived dashboard routers above every app route priority", () => {
    // Given
    const domain = " Custom.Test. ";
    // When
    const config = Bun.YAML.parse(renderTraefikDashboardConfig(domain));
    // Then
    expect(TRAEFIK_DASHBOARD_PRIORITY).toBeGreaterThan(ROUTE_PRIORITY_MAX);
    expect(config).toEqual({
      http: {
        routers: {
          dashboard: {
            rule: 'Host("traefik.custom.test")',
            priority: TRAEFIK_DASHBOARD_PRIORITY,
            service: "api@internal",
            entryPoints: ["web", "web-published"],
          },
          "dashboard-https": {
            rule: 'Host("traefik.custom.test")',
            priority: TRAEFIK_DASHBOARD_PRIORITY,
            service: "api@internal",
            entryPoints: ["websecure", "websecure-published"],
            tls: {},
          },
        },
      },
    });
  });

  test("does not author extra_hosts; host reachability is planner-owned", async () => {
    const config = await decodeConfig();
    expect(config.extra_hosts).toBeUndefined();
  });

  test("adds NET_BIND_SERVICE so privileged loopback ports can be acquired", async () => {
    // Given: the bundled Traefik global ServiceConfig.
    const config = await decodeConfig();

    // When: compose capabilities are read.
    const capabilities = config.cap_add;

    // Then: NET_BIND_SERVICE is present for privileged-port insurance.
    expect(capabilities).toEqual(["NET_BIND_SERVICE"]);
  });
});

describe("buildTraefikServiceConfig", () => {
  test("publishes chosen host ports on loopback ingress endpoints", () => {
    // Given: chosen HTTP 8080 and HTTPS 8443.
    const chosen = { http: 8080, https: 8443, advertised: { http: 8080, https: 8443 } };

    // When: the Traefik ServiceConfig is built from that pair.
    const config = buildTraefikServiceConfig(chosen);

    // Then: endpoints publish 8080/8443 on container 80/443 at 127.0.0.1, not 38080/38443.
    expect(config.endpoints).toEqual([
      {
        kind: "published",
        name: "web",
        protocol: "http",
        port: 80,
        publication: { bindAddress: "127.0.0.1", hostPort: 8080 },
      },
      {
        kind: "published",
        name: "websecure",
        protocol: "https",
        port: 443,
        publication: { bindAddress: "127.0.0.1", hostPort: 8443 },
      },
    ]);
    const hostPorts = (config.endpoints ?? []).flatMap((endpoint) =>
      endpoint.kind === "published" ? [endpoint.publication.hostPort] : [],
    );
    expect(hostPorts).not.toContain(38080);
    expect(hostPorts).not.toContain(38443);
  });

  test("normalizes localhost to 127.0.0.1 before publishing", () => {
    // Given: a hostname bind that Docker cannot publish.
    const chosen = {
      http: 8080,
      https: 8443,
      advertised: { http: 8080, https: 8443 },
      bindAddress: "localhost",
    };

    // When: the Traefik ServiceConfig is built from that pair.
    const config = buildTraefikServiceConfig(chosen);

    // Then: both ingress endpoints publish on the IPv4 loopback address.
    expect(
      (config.endpoints ?? [])
        .filter((endpoint) => endpoint.kind === "published")
        .map((endpoint) => endpoint.publication.bindAddress),
    ).toEqual(["127.0.0.1", "127.0.0.1"]);
  });

  test("publishes on the configured bind address", () => {
    // Given: chosen ports on 0.0.0.0.
    const chosen = {
      http: 8080,
      https: 8443,
      advertised: { http: 8080, https: 8443 },
      bindAddress: "0.0.0.0",
    };

    // When: the Traefik ServiceConfig is built from that pair.
    const config = buildTraefikServiceConfig(chosen);

    // Then: both ingress endpoints publish on the configured bind, not loopback.
    expect(config.endpoints).toEqual([
      {
        kind: "published",
        name: "web",
        protocol: "http",
        port: 80,
        publication: { bindAddress: "0.0.0.0", hostPort: 8080 },
      },
      {
        kind: "published",
        name: "websecure",
        protocol: "https",
        port: 443,
        publication: { bindAddress: "0.0.0.0", hostPort: 8443 },
      },
    ]);
  });

  test("default export publishes the ConfigService router.bindAddress", async () => {
    // Given: global config sets a non-loopback bind.
    const loaded = Schema.decodeUnknownSync(GlobalConfig)({ router: { bindAddress: "10.0.0.8" } });

    // When: the global service Effect runs with that ConfigService.
    const config = await Effect.runPromise(
      traefikGlobalService.pipe(
        Effect.provideService(
          ConfigService,
          ConfigService.of({
            load: Effect.succeed(loaded),
            get: (key) => Effect.succeed(loaded[key]),
          }),
        ),
      ),
    );

    // Then: both ingress endpoints publish on that bind.
    const published = (config.endpoints ?? []).filter((endpoint) => endpoint.kind === "published");
    expect(published.map((endpoint) => endpoint.publication.bindAddress)).toEqual(["10.0.0.8", "10.0.0.8"]);
  });

  test("default export publishes localhost as 127.0.0.1", async () => {
    // Given: the env overlay sets a hostname bind Docker cannot publish.
    const previous = process.env.LANDO_ROUTER_BIND_ADDRESS;
    process.env.LANDO_ROUTER_BIND_ADDRESS = "localhost";
    try {
      const config = await decodeConfig();
      const published = (config.endpoints ?? []).filter((endpoint) => endpoint.kind === "published");
      expect(published.map((endpoint) => endpoint.publication.bindAddress)).toEqual([
        "127.0.0.1",
        "127.0.0.1",
      ]);
    } finally {
      if (previous === undefined) {
        Reflect.deleteProperty(process.env, "LANDO_ROUTER_BIND_ADDRESS");
      } else {
        process.env.LANDO_ROUTER_BIND_ADDRESS = previous;
      }
    }
  });

  test("default export publishes the persisted acquisition fingerprint", async () => {
    // Given: setup already acquired 10.0.0.8 while ConfigService asks for every interface.
    const paths = makeLandoPaths();
    const stateFile = acquisitionStateFile({
      platform: paths.platform,
      globalAppRoot: paths.globalAppRoot,
    });
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(
      stateFile,
      `${JSON.stringify({
        mode: "fallback",
        httpPort: 8080,
        httpsPort: 8443,
        fallbackReasons: { http: "occupied", https: "occupied" },
        notices: [],
        fingerprint: { http: [80, 8080], https: [443, 8443], bindAddress: "10.0.0.8" },
      })}\n`,
    );
    const loaded = Schema.decodeUnknownSync(GlobalConfig)({ router: { bindAddress: "0.0.0.0" } });

    try {
      const config = await Effect.runPromise(
        traefikGlobalService.pipe(
          Effect.provideService(
            ConfigService,
            ConfigService.of({
              load: Effect.succeed(loaded),
              get: (key) => Effect.succeed(loaded[key]),
            }),
          ),
        ),
      );
      const published = (config.endpoints ?? []).filter((endpoint) => endpoint.kind === "published");
      expect(published.map((endpoint) => endpoint.publication.bindAddress)).toEqual(["10.0.0.8", "10.0.0.8"]);
      expect(published.map((endpoint) => endpoint.publication.hostPort)).toEqual([8080, 8443]);
    } finally {
      rmSync(stateFile, { force: true });
    }
  });

  test("default export honors LANDO_ROUTER_BIND_ADDRESS", async () => {
    // Given: the friendly env overlay sets a non-loopback bind and ConfigService is absent.
    const previous = process.env.LANDO_ROUTER_BIND_ADDRESS;
    process.env.LANDO_ROUTER_BIND_ADDRESS = "192.168.4.2";
    try {
      // When: the global service Effect runs.
      const config = await decodeConfig();

      // Then: both ingress endpoints publish on that bind.
      const published = (config.endpoints ?? []).filter((endpoint) => endpoint.kind === "published");
      expect(published.map((endpoint) => endpoint.publication.bindAddress)).toEqual([
        "192.168.4.2",
        "192.168.4.2",
      ]);
    } finally {
      if (previous === undefined) {
        Reflect.deleteProperty(process.env, "LANDO_ROUTER_BIND_ADDRESS");
      } else {
        process.env.LANDO_ROUTER_BIND_ADDRESS = previous;
      }
    }
  });

  test("publishes last-resort host ports when they are the chosen pair", () => {
    // Given: the chosen pair is the last-resort 38080/38443.
    const chosen = { http: 38080, https: 38443, advertised: { http: 38080, https: 38443 } };

    // When: the Traefik ServiceConfig is built from that pair.
    const config = buildTraefikServiceConfig(chosen);

    // Then: those host ports are present on the published endpoints.
    const hostPorts = (config.endpoints ?? []).flatMap((endpoint) =>
      endpoint.kind === "published" ? [endpoint.publication.hostPort] : [],
    );
    expect(hostPorts).toContain(38080);
    expect(hostPorts).toContain(38443);
  });

  test("moves management off 8080 when HTTP publishes on 8080 and passes it to healthcheck", () => {
    // Given: HTTP 8080 (same number as the default management port).
    const chosen = { http: 8080, https: 8443, advertised: { http: 8080, https: 8443 } };

    // When: the Traefik ServiceConfig is built from that pair.
    const config = buildTraefikServiceConfig(chosen);
    const text = commandText(config);

    // Then: management moves to 8081, healthcheck targets it, and ports is expose-only on 8081.
    expect(config.ports).toEqual([{ protocol: "tcp", target: 8081 }]);
    expect(config.readiness).toMatchObject({
      kind: "command",
      command: ["traefik", "healthcheck", "--ping", "--entrypoints.traefik.address=:8081"],
    });
    expect(text).toContain("--entrypoints.traefik.address=:8081");
    expect(text).toContain("--entrypoints.web-published.address=:8080");
    expect(text).toContain("--entrypoints.websecure-published.address=:8443");
    expect(config.environment).toEqual({ LANDO_PUBLISHED_HTTPS_PORT: "8443" });
  });

  test("parks both published entrypoints for socket-helper 80/443 and stays identical across repeated builds", () => {
    const ports = resolveTraefikPublishPorts({
      mode: "socket-helper",
      httpPort: 80,
      httpsPort: 443,
      bindHttpPort: 8080,
      bindHttpsPort: 8443,
    });
    const first = buildTraefikServiceConfig(ports);
    const second = buildTraefikServiceConfig(ports);

    expect(first).toEqual(second);
    const text = commandText(first);
    expect(text).toContain("--entrypoints.traefik.address=:8080");
    expect(text).toContain("--entrypoints.web-published.address=127.0.0.1:8081");
    expect(text).toContain("--entrypoints.websecure-published.address=127.0.0.1:8082");
  });
});

describe("resolveTraefikPublishPorts", () => {
  test("defaults to last-resort loopback ports when acquisition state is absent", () => {
    // Given: no acquisition state.
    const state = undefined;

    // When: publish ports are resolved.
    const ports = resolveTraefikPublishPorts(state);

    // Then: last-resort 38080/38443 are chosen and advertised.
    expect(ports).toEqual({ http: 38080, https: 38443, advertised: { http: 38080, https: 38443 } });
  });

  test("uses fallback httpPort and httpsPort as publish ports", () => {
    // Given: fallback-like state with 8080/8443.
    const state = { httpPort: 8080, httpsPort: 8443 };

    // When: publish ports are resolved.
    const ports = resolveTraefikPublishPorts(state);

    // Then: those host ports are the publish and advertised pair.
    expect(ports).toEqual({ http: 8080, https: 8443, advertised: { http: 8080, https: 8443 } });
  });

  test("uses socket-helper bind ports as publish ports", () => {
    // Given: socket-helper state with public 80/443 and bind 8080/8443.
    const state = {
      httpPort: 80,
      httpsPort: 443,
      bindHttpPort: 8080,
      bindHttpsPort: 8443,
    };

    // When: publish ports are resolved.
    const ports = resolveTraefikPublishPorts(state);

    // Then: the container publishes on the bind ports while advertising 80/443.
    expect(ports).toEqual({ http: 8080, https: 8443, advertised: { http: 80, https: 443 } });
  });

  test("does not publish 80/443 for socket-helper state without bind ports", () => {
    // Given: pre-bind-port socket-helper JSON with public 80/443 only.
    const state = { mode: "socket-helper", httpPort: 80, httpsPort: 443 };

    // When: publish ports are resolved.
    const ports = resolveTraefikPublishPorts(state);

    // Then: Traefik stays on the last-resort hop pair while advertising 80/443.
    expect(ports).toEqual({ http: 38080, https: 38443, advertised: { http: 80, https: 443 } });
  });
});
