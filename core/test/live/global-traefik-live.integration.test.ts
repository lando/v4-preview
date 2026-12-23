import { describe, expect, test } from "bun:test";
import { runHealthcheckProbe } from "@lando/container-runtime/healthcheck-probe";
import { containerHelperTestOptions } from "@lando/container-runtime/testing/exec-supervision";
import {
  type LiveDataRoot,
  allocateFreePort,
  withLiveDataRoot,
} from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { resolveLiveProviderSocket } from "@lando/core/testing";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, exec, makePodmanApiClient } from "@lando/provider-lando";
import { TRAEFIK_DYNAMIC_CONFIG_DIR, TRAEFIK_IMAGE, globalServices } from "@lando/proxy-traefik";
import {
  AppId,
  type CurrentExecutableAppPlan,
  HealthcheckPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { NGINX_DEFAULT_IMAGE } from "@lando/service-lando/services/default-images";
import { DateTime, Effect, Schema } from "effect";
import { currentTestPlan } from "../_support/value-contracts.ts";

const providerId = ProviderId.make("lando");
// Host ports are per run: a fixed port collides with any other runtime on a shared loopback.
const TRAEFIK_WEB_PORT = await allocateFreePort();
// The real global app owns `lando-global-*`; this synthetic router is a separate app that still joins the
// shared cross-app network, so it must never claim (or tear down) the reserved "global" identity.
const TRAEFIK_APP_SLUG = `traefik-live-${crypto.randomUUID().slice(0, 8)}`;
const SHOP_APP_SLUG = `shop-live-${crypto.randomUUID().slice(0, 8)}`;
const SHOP_BACKEND_PORT = await allocateFreePort();
const SHOP_HOSTNAME = "web.shop.lndo.site";
const SHOP_BACKEND = `web.${SHOP_APP_SLUG}.internal:${SHOP_BACKEND_PORT}`;

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-30T00:00:00Z"),
  source: "global-traefik-live.integration.test",
  runtime: 4 as const,
};

const appPlan = (root: LiveDataRoot, slug: string, service: ServicePlan): CurrentExecutableAppPlan =>
  currentTestPlan({
    id: AppId.make(slug),
    name: slug,
    slug,
    root: root.appRoot,
    identity: root.identityFor(),
    networking: root.networkingFor(slug, [service.name]),
    provider: providerId,
    services: { [service.name]: service },
    routes: [],
    stores: [],
    fileSync: [],
    metadata,
    extensions: {},
  });

const nginxStartScript = [
  "cat > /etc/nginx/conf.d/default.conf <<'LANDO_NGINX_CONF'",
  "server {",
  `  listen ${SHOP_BACKEND_PORT};`,
  "  location / {",
  "    root /usr/share/nginx/html;",
  "    index index.html index.htm;",
  "  }",
  "}",
  "LANDO_NGINX_CONF",
  "exec nginx -g 'daemon off;'",
].join("\n");

const nginxService = (): ServicePlan =>
  makeServicePlanFixture({
    type: "compose",
    provider: providerId,
    artifact: { kind: "ref", ref: NGINX_DEFAULT_IMAGE },
    command: ["sh", "-c", nginxStartScript],
    endpoints: [
      {
        kind: "published",
        port: SHOP_BACKEND_PORT,
        protocol: "http",
        name: "web",
        publication: { hostPort: SHOP_BACKEND_PORT },
      },
    ],
  });

const dynamicRouteConfig = [
  "http:",
  "  routers:",
  "    shop:",
  `      rule: "Host(\`${SHOP_HOSTNAME}\`)"`,
  "      service: shop",
  "      entryPoints:",
  "        - web",
  "  services:",
  "    shop:",
  "      loadBalancer:",
  "        servers:",
  `          - url: "http://${SHOP_BACKEND}"`,
  "",
].join("\n");

const traefikStartScript = [
  `mkdir -p ${TRAEFIK_DYNAMIC_CONFIG_DIR}`,
  `cat > ${TRAEFIK_DYNAMIC_CONFIG_DIR}/shop.yml <<'LANDO_TRAEFIK_SHOP'`,
  dynamicRouteConfig.trimEnd(),
  "LANDO_TRAEFIK_SHOP",
  [
    "exec traefik",
    "--log.level=INFO",
    "--api.dashboard=true",
    "--api.insecure=true",
    `--entrypoints.web.address=:${TRAEFIK_WEB_PORT}`,
    "--entrypoints.traefik.address=:8080",
    "--ping=true",
    "--ping.entrypoint=traefik",
    `--providers.file.directory=${TRAEFIK_DYNAMIC_CONFIG_DIR}`,
    "--providers.file.watch=true",
  ].join(" "),
].join("\n");

const traefikService = (readiness: HealthcheckPlan): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make("traefik"),
    type: "compose",
    provider: providerId,
    artifact: { kind: "ref", ref: TRAEFIK_IMAGE },
    command: ["sh", "-c", traefikStartScript],
    readiness,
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

const fetchThroughTraefik = async (timeoutMs: number): Promise<Response> => {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${TRAEFIK_WEB_PORT}/`, {
        headers: { Host: SHOP_HOSTNAME },
      });
      if (response.ok) return response;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Traefik did not route to nginx within ${timeoutMs}ms: ${String(lastError)}`);
};

describe("global Traefik routing — live integration", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "routes a per-app service through Traefik by Host header over the shared cross-app network",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath ?? "";
      expect(socketPath).toBeTruthy();

      const api = makePodmanApiClient(socketPath);
      const helperOptions = await Effect.runPromise(containerHelperTestOptions(api));
      await withLiveDataRoot({ api, prefix: "lando-global-traefik-live-" }, async (root) => {
        const shopPlan = appPlan(root, SHOP_APP_SLUG, nginxService());
        const contribution = globalServices.get("traefik");
        if (contribution === undefined) throw new Error("Missing bundled Traefik service");
        const config = await Effect.runPromise(contribution);
        const readiness = Schema.decodeUnknownSync(HealthcheckPlan)(config.readiness);
        const probeCommand = readiness.command;
        if (probeCommand === undefined || typeof probeCommand === "string")
          throw new Error("Traefik readiness requires an argv command");
        const traefikPlan = appPlan(root, TRAEFIK_APP_SLUG, traefikService(readiness));

        await Effect.runPromise(acquirePlanImages(shopPlan, api));
        const shopApplied = await Effect.runPromise(bringUp(shopPlan, { api, ...helperOptions }));
        expect(shopApplied.changed).toBe(true);

        await Effect.runPromise(acquirePlanImages(traefikPlan, api));
        const traefikApplied = await Effect.runPromise(bringUp(traefikPlan, { api, ...helperOptions }));
        expect(traefikApplied.changed).toBe(true);

        const ready = await Effect.runPromise(
          runHealthcheckProbe(
            { id: "traefik-live:readiness", plan: readiness },
            exec(
              traefikPlan,
              { app: traefikPlan.id, service: ServiceName.make("traefik") },
              { command: probeCommand },
              { api, raw: true },
            ).pipe(Effect.map((result) => (result.exitCode === 0 ? ("green" as const) : ("red" as const)))),
            Effect.succeed("red" as const),
          ),
        );
        expect(ready.outcome).toBe("green");

        const response = await fetchThroughTraefik(120_000);
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("nginx");
        await Effect.runPromise(
          bringDown(traefikPlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
        await Effect.runPromise(
          bringDown(shopPlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    240_000,
  );
});
