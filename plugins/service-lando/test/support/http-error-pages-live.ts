import { expect } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { allocateFreePort } from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { dispatchesArtifactBuild } from "@lando/engine/services/build-artifact-runner";
import { buildKeyForService } from "@lando/engine/services/build-key";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { buildArtifactWithSources } from "@lando/engine/testing/build-source-store";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, layer as makeProviderLayer } from "@lando/provider-lando";
import {
  AbsolutePath,
  AppId,
  type CurrentExecutableAppPlan,
  LandofileShape,
  ProviderId,
  type ServiceConfig,
  ServiceName,
  type ServicePlan,
  landoNetworkingPlan,
} from "@lando/sdk/schema";
import { RuntimeProvider, type ServiceType } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Clock, Effect, Schema } from "effect";

import { apacheServiceType } from "../../src/services/apache.ts";
import { landoErrorPageBytes } from "../../src/services/http-errors.ts";
import { nginxServiceType } from "../../src/services/nginx.ts";
import { php83ServiceType } from "../../src/services/php.ts";
import { staticCaddyServiceType, staticNginxServiceType } from "../../src/services/static.ts";
import { composeServicePlan } from "./compose-harness.ts";
import type { ErrorPageCase } from "./http-error-pages-cases.ts";
import { liveBuildLabels, makeLiveBuildApi } from "./live-build-cache.ts";

const providerId = ProviderId.make("lando");
const metadata = {
  resolvedAt: "2026-09-13T00:00:00Z",
  source: "http-error-pages-live.integration.test",
  runtime: 4 as const,
};

export type ErrorPageServer =
  | "static"
  | "nginx"
  | "nginx-fpm"
  | "nginx-fpm-upload-dirs"
  | "apache"
  | "apache-static"
  | "apache-port"
  | "apache-upload-dirs"
  | "caddy";

interface ServiceSpec {
  readonly name: string;
  readonly serviceType: ServiceType;
  readonly config: Record<string, unknown>;
}

// The Landofile shapes a user would author. PHP services omit `image:` so the
// planner emits the Lando-owned Apache/FPM start commands; the stock base image
// still runs them because the skipped build steps only add Composer and Xdebug.
const serviceSpecs = (server: ErrorPageServer, hostPort: number): ReadonlyArray<ServiceSpec> => {
  const ports = [`127.0.0.1:${hostPort}:80`];
  switch (server) {
    case "apache-static":
      return [
        {
          name: "web",
          serviceType: apacheServiceType,
          config: { type: "apache", webroot: "/app/dist", ports },
        },
      ];
    case "static":
      return [
        {
          name: "web",
          serviceType: staticNginxServiceType,
          config: { type: "static", webroot: "/app/dist", ports },
        },
      ];
    case "nginx":
      return [
        {
          name: "web",
          serviceType: nginxServiceType,
          config: { type: "nginx", webroot: "/app/dist", ports },
        },
      ];
    case "caddy":
      return [
        {
          name: "web",
          serviceType: staticCaddyServiceType,
          config: { type: "static:caddy", webroot: "/app/dist", ports },
        },
      ];
    case "nginx-fpm":
      return [
        {
          name: "appserver",
          serviceType: php83ServiceType,
          config: { type: "php:8.3", via: "fpm", xdebug: false },
        },
        {
          name: "edge",
          serviceType: nginxServiceType,
          config: { type: "nginx", backend: "appserver", ports },
        },
      ];
    case "nginx-fpm-upload-dirs":
      return [
        {
          name: "appserver",
          serviceType: php83ServiceType,
          config: { type: "php:8.3", via: "fpm", xdebug: false },
        },
        {
          name: "edge",
          serviceType: nginxServiceType,
          config: {
            type: "nginx",
            backend: "appserver",
            uploadDirs: ["sites/*/files", "uploads*"],
            ports,
          },
        },
      ];
    case "apache":
    case "apache-port":
      return [
        {
          name: "appserver",
          serviceType: php83ServiceType,
          config: {
            type: "php:8.3",
            via: "apache",
            xdebug: false,
            allowOverride: true,
            ...(server === "apache-port" ? { port: 8080, ports: [`127.0.0.1:${hostPort}:8080`] } : { ports }),
          },
        },
      ];
    case "apache-upload-dirs":
      return [
        {
          name: "appserver",
          serviceType: php83ServiceType,
          config: {
            type: "php:8.3",
            via: "apache",
            xdebug: false,
            allowOverride: true,
            uploadDirs: ["sites/*/files", "uploads*"],
            ports,
          },
        },
      ];
    default: {
      const exhaustive: never = server;
      throw new Error(`unhandled server ${String(exhaustive)}`);
    }
  }
};

const decodeService = (appName: string, spec: ServiceSpec): ServiceConfig => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: appName,
    services: { [spec.name]: spec.config },
  });
  const service = landofile.services?.[ServiceName.make(spec.name)];
  if (service === undefined) throw new Error(`${spec.name} service missing`);
  return service;
};

const writeFixtures = async (root: string, files: Readonly<Record<string, string>>): Promise<void> => {
  // Server workers run as an unprivileged container user, so the app root must
  // stay traversable beyond the owner that `mkdtemp` restricts it to.
  await chmod(root, 0o755);
  for (const [relative, content] of Object.entries(files)) {
    const target = join(root, relative);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, { mode: 0o644 });
  }
};

/** The HTTP client the owning test lends to the harness; support code never reaches for global fetch. */
export type HttpClient = typeof fetch;

export interface ErrorPageStackOptions {
  readonly socketPath: string;
  readonly server: ErrorPageServer;
  readonly files: Readonly<Record<string, string>>;
  readonly request: HttpClient;
}

export interface ErrorPageStack {
  readonly server: ErrorPageServer;
  readonly baseUrl: string;
  readonly request: HttpClient;
  readonly stop: () => Promise<void>;
}

export const startErrorPageStack = async ({
  socketPath,
  server,
  files,
  request,
}: ErrorPageStackOptions): Promise<ErrorPageStack> => {
  const slug = `errpages-${server}-${crypto.randomUUID().slice(0, 8)}`;
  const root = await mkdtemp(join(tmpdir(), `lando-${slug}-`));
  await writeFixtures(root, files);
  const hostPort = await allocateFreePort();

  const services: Array<ServicePlan> = [];
  for (const spec of serviceSpecs(server, hostPort)) {
    services.push(
      await composeServicePlan({
        serviceType: spec.serviceType,
        service: decodeService(slug, spec),
        appRoot: root,
        appName: slug,
        serviceName: spec.name,
        metadata,
      }),
    );
  }
  const [first] = services;
  if (first === undefined) throw new Error(`${server} stack has no services`);
  const plan = makeExecutableAppPlanFixture({
    id: AppId.make(slug),
    name: slug,
    slug,
    root: AbsolutePath.make(root),
    provider: providerId,
    services: Object.fromEntries(services.map((service) => [service.name, service])),
    networking: landoNetworkingPlan({
      slug,
      serviceNames: services.map((service) => service.name),
      sharedCrossAppNetwork: false,
    }),
    primaryService: undefined,
    metadata: first.metadata,
  });
  const api = makeLiveBuildApi(socketPath);
  const baseUrl = `http://127.0.0.1:${hostPort}`;
  const provider = await Effect.runPromise(
    RuntimeProvider.pipe(
      Effect.provide(
        makeProviderLayer({
          platform: "linux",
          podmanApi: api,
          sanitizeAppliedPlan: stripHostProxyRunLando,
        }),
      ),
    ),
  );

  let activePlan: CurrentExecutableAppPlan = plan;
  const stop = async () => {
    try {
      await Effect.runPromise(
        bringDown(activePlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  try {
    await Effect.runPromise(acquirePlanImages(plan, api));
    // The generated pages and Apache's retired default site are image content,
    // so a service with image build steps runs its derived image; one without
    // runs the pulled base image, as Lando does.
    const derived: Array<ServicePlan> = [];
    for (const service of services) {
      if (!dispatchesArtifactBuild(service)) {
        derived.push(service);
        continue;
      }
      const buildKey = await Effect.runPromise(buildKeyForService(provider, service));
      const artifact = await buildArtifactWithSources(provider, {
        labels: liveBuildLabels(),
        app: plan.id,
        service: service.name,
        plan,
        buildKey,
        ref: `lando-build-test-${crypto.randomUUID()}-${service.name}`,
      });
      derived.push({ ...service, artifact: { kind: "ref", ref: artifact.ref } });
    }
    activePlan = {
      ...plan,
      services: Object.fromEntries(derived.map((service) => [service.name, service])),
    };
    const applied = await Effect.runPromise(bringUp(activePlan, { api }));
    expect(applied.changed).toBe(true);
    await waitForIndex(request, baseUrl, 120_000);
  } catch (error) {
    await stop().catch((cleanupError: unknown) => {
      throw new AggregateError([error, cleanupError], `${slug} failed to start, and its cleanup failed too`);
    });
    throw error;
  }
  return { server, baseUrl, request, stop };
};

const waitForIndex = async (request: HttpClient, baseUrl: string, timeoutMs: number): Promise<void> => {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  let lastError: Error | undefined;
  while ((await Effect.runPromise(Clock.currentTimeMillis)) < deadline) {
    try {
      const response = await request(`${baseUrl}/`, { signal: AbortSignal.timeout(5_000) });
      await response.body?.cancel();
      if (response.status === 200) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`web server did not serve its index within ${timeoutMs}ms: ${String(lastError)}`);
};

export const runErrorPageCase = async (stack: ErrorPageStack, testCase: ErrorPageCase): Promise<void> => {
  const response = await stack.request(`${stack.baseUrl}${testCase.path}`, {
    method: testCase.method,
    headers: testCase.accept === undefined ? {} : { Accept: testCase.accept },
    ...(testCase.method === "POST" ? { body: "x=1" } : {}),
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.text();
  const expectedBody =
    "page" in testCase.body ? landoErrorPageBytes(testCase.body.page) : testCase.body.exact;

  expect(response.status).toBe(testCase.status);
  expect(body).toBe(testCase.method === "HEAD" ? "" : expectedBody);
  if ("page" in testCase.body) expect(response.headers.get("content-type")).toMatch(/^text\/html/u);
  if (testCase.headers !== undefined) {
    expect(response.headers.get("x-app-marker")).toBe(testCase.headers.marker);
    if (testCase.headers.cookie !== undefined)
      expect(response.headers.get("set-cookie")).toBe(testCase.headers.cookie);
    if (testCase.headers.cacheControl !== undefined) {
      expect(response.headers.get("cache-control")).toBe(testCase.headers.cacheControl);
    }
  }
};
