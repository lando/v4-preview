import { describe, expect, test } from "bun:test";
import { containerHelperTestOptions } from "@lando/container-runtime/testing/exec-supervision";
import {
  type LiveDataRoot,
  allocateFreePort,
  withLiveDataRoot,
} from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { resolveLiveProviderSocket } from "@lando/core/testing";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, makePodmanApiClient } from "@lando/provider-lando";
import { TRAEFIK_DYNAMIC_CONFIG_DIR, TRAEFIK_IMAGE, renderTraefikDynamicConfig } from "@lando/proxy-traefik";
import {
  AppId,
  type CurrentExecutableAppPlan,
  PortNumber,
  ProviderId,
  type RoutePlan,
  ServiceName,
  type ServicePlan,
  appIdentityKey,
} from "@lando/sdk/schema";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { NGINX_DEFAULT_IMAGE } from "@lando/service-lando/services/default-images";
import { DateTime, Effect } from "effect";
import { currentTestPlan } from "../_support/value-contracts.ts";

const providerId = ProviderId.make("lando");
const TRAEFIK_WEB_PORT = await allocateFreePort();
const BACKEND_PORT = await allocateFreePort();
const SLUG = `route-filters-${crypto.randomUUID().slice(0, 8)}`;
const FILTERED_HOSTNAME = `filtered.${SLUG}.lndo.site`;
const RAW_HOSTNAME = `raw.${SLUG}.lndo.site`;
const BACKEND_CONTENT = "lando route filter backend\n";

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-30T00:00:00Z"),
  source: "route-filters-live.integration.test",
  runtime: 4 as const,
};

const appPlan = (
  root: LiveDataRoot,
  slug: string,
  service: ServicePlan,
  planRoutes: ReadonlyArray<RoutePlan>,
): CurrentExecutableAppPlan =>
  currentTestPlan({
    id: AppId.make(slug),
    name: slug,
    slug,
    root: root.appRoot,
    identity: root.identityFor(),
    networking: root.networkingFor(slug, [service.name]),
    provider: providerId,
    services: { [service.name]: service },
    routes: planRoutes,
    stores: [],
    fileSync: [],
    metadata,
    extensions: {},
  });

const backend = {
  service: ServiceName.make("web"),
  protocol: "http",
  port: PortNumber.make(BACKEND_PORT),
} as const;

const routes: ReadonlyArray<RoutePlan> = [
  {
    hostname: FILTERED_HOSTNAME,
    priority: 2,
    scheme: "http",
    service: backend.service,
    pathPrefix: "/api",
    filters: [
      { kind: "stripPrefix", prefix: "/api" },
      { kind: "responseHeader", header: "X-Lando-Route", value: "filtered" },
    ],
    backend,
  },
  {
    hostname: RAW_HOSTNAME,
    priority: 2,
    scheme: "http",
    service: backend.service,
    pathPrefix: "/api",
    backend,
  },
];

const nginxStartScript = [
  "cat > /usr/share/nginx/html/index.html <<'LANDO_CONTENT'",
  BACKEND_CONTENT.trimEnd(),
  "LANDO_CONTENT",
  "cat > /etc/nginx/conf.d/default.conf <<'LANDO_NGINX_CONF'",
  "server {",
  `  listen ${BACKEND_PORT};`,
  "  location / {",
  "    root /usr/share/nginx/html;",
  "    index index.html index.htm;",
  "  }",
  "}",
  "LANDO_NGINX_CONF",
  "exec nginx -g 'daemon off;'",
].join("\n");

const nginxService: ServicePlan = makeServicePlanFixture({
  name: backend.service,
  type: "compose",
  provider: providerId,
  artifact: { kind: "ref", ref: NGINX_DEFAULT_IMAGE },
  command: ["sh", "-c", nginxStartScript],
  endpoints: [
    {
      kind: "published",
      port: BACKEND_PORT,
      protocol: "http",
      name: "web",
      publication: { hostPort: BACKEND_PORT },
    },
  ],
});

const traefikStartScript = [
  `mkdir -p ${TRAEFIK_DYNAMIC_CONFIG_DIR}`,
  `cat > ${TRAEFIK_DYNAMIC_CONFIG_DIR}/route-filters.yml <<'LANDO_TRAEFIK_ROUTES'`,
  renderTraefikDynamicConfig(routes, {
    id: AppId.make(SLUG),
    kind: "user" as const,
    ownerKey: appIdentityKey("owner", SLUG),
  }).trimEnd(),
  "LANDO_TRAEFIK_ROUTES",
  [
    "exec traefik",
    "--log.level=INFO",
    "--api.dashboard=true",
    "--api.insecure=true",
    `--entrypoints.web.address=:${TRAEFIK_WEB_PORT}`,
    "--entrypoints.traefik.address=:8080",
    "--entrypoints.web-published.address=127.0.0.1:8081",
    "--entrypoints.websecure-published.address=127.0.0.1:8082",
    `--providers.file.directory=${TRAEFIK_DYNAMIC_CONFIG_DIR}`,
    "--providers.file.watch=true",
  ].join(" "),
].join("\n");

const traefikService: ServicePlan = makeServicePlanFixture({
  name: ServiceName.make("traefik"),
  type: "compose",
  provider: providerId,
  artifact: { kind: "ref", ref: TRAEFIK_IMAGE },
  command: ["sh", "-c", traefikStartScript],
  endpoints: [
    {
      kind: "published",
      port: TRAEFIK_WEB_PORT,
      protocol: "http",
      name: "web",
      publication: { hostPort: TRAEFIK_WEB_PORT },
    },
  ],
});

const fetchThroughTraefik = async (hostname: string, timeoutMs: number): Promise<Response> => {
  const deadline = Date.now() + timeoutMs;
  let lastError: Error | undefined;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${TRAEFIK_WEB_PORT}/api/index.html`, {
        headers: { Host: hostname },
        signal: AbortSignal.timeout(Math.min(5_000, Math.max(1, deadline - Date.now()))),
      });
      // Wait for nginx, not Traefik's own startup 404 or gateway errors.
      if (response.headers.get("server")?.includes("nginx")) return response;
      lastError = new Error(`HTTP ${response.status}`);
      await response.body?.cancel();
    } catch (err) {
      if (!(err instanceof Error)) throw err;
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Traefik did not route to nginx within ${timeoutMs}ms: ${String(lastError)}`);
};

describe("route filters — live integration", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "applies explicit filters while forwarding an unfiltered path prefix verbatim",
    async () => {
      // Given: two path routes to the same nginx backend, only one with filters.
      const socketPath = resolveLiveProviderSocket()?.socketPath ?? "";
      expect(socketPath).toBeTruthy();
      const api = makePodmanApiClient(socketPath);
      const helperOptions = await Effect.runPromise(containerHelperTestOptions(api));
      await withLiveDataRoot({ api, prefix: "lando-route-filters-live-" }, async (root) => {
        const backendPlan = appPlan(root, SLUG, nginxService, routes);
        const proxyPlan = appPlan(root, `${SLUG}-proxy`, traefikService, []);

        await Effect.runPromise(acquirePlanImages(backendPlan, api));
        const backendApplied = await Effect.runPromise(bringUp(backendPlan, { api, ...helperOptions }));
        expect(backendApplied.changed).toBe(true);
        await Effect.runPromise(acquirePlanImages(proxyPlan, api));
        const traefikApplied = await Effect.runPromise(bringUp(proxyPlan, { api, ...helperOptions }));
        expect(traefikApplied.changed).toBe(true);

        // When: the same path is requested through each Host-selected route.
        const filtered = await fetchThroughTraefik(FILTERED_HOSTNAME, 120_000);
        const raw = await fetchThroughTraefik(RAW_HOSTNAME, 120_000);

        // Then: stripping and response headers are explicit, never implicit.
        expect(filtered.status).toBe(200);
        expect(await filtered.text()).toBe(BACKEND_CONTENT);
        expect(filtered.headers.get("x-lando-route")).toBe("filtered");
        expect(raw.status).toBe(404);
        expect(await raw.text()).toContain("nginx");
        expect(raw.headers.get("x-lando-route")).toBeNull();
        await Effect.runPromise(
          bringDown(proxyPlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
        await Effect.runPromise(
          bringDown(backendPlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    240_000,
  );
});
