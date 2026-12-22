import { describe, expect, test } from "bun:test";
import { containerHelperTestOptions } from "@lando/container-runtime/testing/exec-supervision";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { resolveLiveProviderSocket } from "@lando/core/testing";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, makePodmanApiClient, pullImage } from "@lando/provider-lando";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type CurrentExecutableAppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
  landoAppNetworkName,
  landoServiceContainerName,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { DateTime, Effect } from "effect";
import { currentTestPlan } from "../_support/value-contracts.ts";

const providerId = ProviderId.make("lando");
const webName = ServiceName.make("web");
const dbName = ServiceName.make("db");
const webPort = 31082;
const sourceRoot = AbsolutePath.make("/tmp/lando-forksrc");

interface ContainerInspect {
  readonly Id?: string;
  readonly State?: {
    readonly Running?: boolean;
    readonly Status?: string;
  };
}

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-31T00:00:00Z"),
  source: "scratch-fork-live.integration.test",
  runtime: 4 as const,
};

const webScript = [
  "const http = require('http');",
  "http.createServer((_request, response) => {",
  "  response.end('scratch fork web ready');",
  `}).listen(${webPort}, '0.0.0.0');`,
].join("\n");

const webService = (): ServicePlan =>
  makeServicePlanFixture({
    name: webName,
    type: "compose",
    provider: providerId,
    artifact: { kind: "ref", ref: "docker.io/library/node:22-alpine" },
    command: ["node", "-e", webScript],
    environment: { PORT: String(webPort) },
  });

const postgresService = (): ServicePlan =>
  makeServicePlanFixture({
    name: dbName,
    type: "compose",
    provider: providerId,
    artifact: { kind: "ref", ref: "docker.io/library/postgres:16-alpine" },
    environment: { POSTGRES_PASSWORD: "lando" },
  });

const appPlan = (slug: string): CurrentExecutableAppPlan => {
  const web = webService();
  const db = postgresService();
  return currentTestPlan({
    id: AppId.make(slug),
    name: slug,
    slug,
    root: sourceRoot,
    provider: providerId,
    primaryService: web.name,
    services: { [web.name]: web, [db.name]: db },
    routes: [],
    stores: [],
    fileSync: [],
    metadata,
    extensions: {},
  });
};

const cloneService = (service: ServicePlan): ServicePlan =>
  makeServicePlanFixture({
    ...service,
    environment: { ...service.environment },
    mounts: [...service.mounts],
    endpoints: [...service.endpoints],
    routes: [...service.routes],
    dependsOn: [...service.dependsOn],
    hostAliases: [...service.hostAliases],
    extensions: { ...service.extensions },
  });

const requireService = (plan: AppPlan, serviceName: ServiceName): ServicePlan => {
  const service = plan.services[serviceName];
  if (service === undefined) throw new Error(`Missing service ${serviceName} in ${plan.slug}.`);
  return service;
};

const rewritePlanIdentity = (plan: CurrentExecutableAppPlan, slug: string): CurrentExecutableAppPlan => {
  const web = cloneService(requireService(plan, webName));
  const db = cloneService(requireService(plan, dbName));
  return makeExecutableAppPlanFixture({
    ...plan,
    id: AppId.make(slug),
    name: slug,
    slug,
    services: { [web.name]: web, [db.name]: db },
    primaryService: plan.primaryService,
  });
};

const containerName = (plan: AppPlan, service: ServicePlan): string =>
  landoServiceContainerName(plan.slug, String(service.name));

const inspectContainers = async (plan: AppPlan, api: ReturnType<typeof makePodmanApiClient>) => {
  const request = api.request;
  if (request === undefined) throw new Error("missing Podman request client");

  return await Promise.all(
    Object.values(plan.services).map(async (service) => {
      const response = await Effect.runPromise(
        request({
          method: "GET",
          path: `/containers/${encodeURIComponent(containerName(plan, service))}/json`,
        }),
      );
      expect(response.status).toBe(200);
      const decoded = JSON.parse(response.body) as ContainerInspect;
      return {
        service: service.name,
        id: decoded.Id,
        running: decoded.State?.Running === true || decoded.State?.Status === "running",
      };
    }),
  );
};

describe("scratch fork app resources — live integration", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "runs a source Node+Postgres app and its scratch fork at the same time",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath ?? "";
      expect(socketPath).toBeTruthy();

      const api = makePodmanApiClient(socketPath);
      const helperOptions = await Effect.runPromise(containerHelperTestOptions(api));
      const sourcePlan = appPlan("forksrc");
      const forkPlan = rewritePlanIdentity(sourcePlan, "scratch-forksrc-abc123");

      await Effect.runPromise(
        Effect.result(
          bringDown(forkPlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        ),
      );
      await Effect.runPromise(
        Effect.result(
          bringDown(sourcePlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        ),
      );

      try {
        await Effect.runPromise(
          acquirePlanImages(sourcePlan, (ref) => pullImage(api, ref, { policy: "missing" })),
        );
        const sourceApplied = await Effect.runPromise(bringUp(sourcePlan, { api, ...helperOptions }));
        expect(sourceApplied.changed).toBe(true);

        await Effect.runPromise(
          acquirePlanImages(forkPlan, (ref) => pullImage(api, ref, { policy: "missing" })),
        );
        const forkApplied = await Effect.runPromise(bringUp(forkPlan, { api, ...helperOptions }));
        expect(forkApplied.changed).toBe(true);

        expect(forkPlan.root).toBe(sourcePlan.root);
        expect(landoAppNetworkName(sourcePlan)).toBe("lando-forksrc");
        expect(landoAppNetworkName(forkPlan)).toBe("lando-scratch-forksrc-abc123");
        expect(landoAppNetworkName(sourcePlan)).not.toBe(landoAppNetworkName(forkPlan));

        const sourceContainers = await inspectContainers(sourcePlan, api);
        const forkContainers = await inspectContainers(forkPlan, api);
        expect(sourceContainers.map((container) => container.running)).toEqual([true, true]);
        expect(forkContainers.map((container) => container.running)).toEqual([true, true]);

        const sourceContainerIds = sourceContainers.map((container) => container.id);
        const forkContainerIds = forkContainers.map((container) => container.id);
        expect(new Set(sourceContainerIds).size).toBe(2);
        expect(new Set(forkContainerIds).size).toBe(2);
        for (const containerId of sourceContainerIds) {
          expect(forkContainerIds).not.toContain(containerId);
        }
      } finally {
        await Effect.runPromise(
          Effect.result(
            bringDown(forkPlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
          ),
        );
        await Effect.runPromise(
          Effect.result(
            bringDown(sourcePlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
          ),
        );
      }
    },
    240_000,
  );
});
