import { describe, expect, test } from "bun:test";
import type {
  EngineHttpRequest,
  EngineHttpResponse,
  PodmanApiClient,
} from "@lando/container-runtime/engine-api";
import {
  installSupervisedExecFixture,
  supervisedExecFixtureOptions,
} from "@lando/container-runtime/testing/exec-supervision";
import { bringUp, exec } from "@lando/provider-lando";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LandofileShape,
  ProviderId,
  ServiceName,
  type ServicePlan,
  landoServiceContainerName,
} from "@lando/sdk/schema";
import type { ServiceTypeHostFacts } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { nodeLtsServiceType, serviceFeatures } from "@lando/service-lando";
import { DateTime, Effect, Schema, Stream } from "effect";
import { decodeNetworkCreate } from "./network-fixture.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const metadata = {
  resolvedAt: "2026-05-18T08:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const host: ServiceTypeHostFacts = {
  os: "linux",
  user: "alpha-tester",
  uid: "1000",
  gid: "1000",
  home: "/home/alpha-tester",
  arch: "x64",
};

const planNodeService = (): Promise<ServicePlan> => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "envapp",
    services: { web: { type: "node:lts" } },
  });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return composeServicePlan({
    serviceType: nodeLtsServiceType,
    service,
    appRoot: "/srv/apps/envapp",
    appName: "envapp",
    serviceName: "web",
    metadata,
    host,
    featureDefinitions: serviceFeatures,
  });
};

const buildPlan = (servicePlan: ServicePlan): AppPlan =>
  makeExecutableAppPlanFixture({
    id: AppId.make("envapp"),
    name: "envapp",
    slug: "envapp",
    root: AbsolutePath.make("/srv/apps/envapp"),
    provider: ProviderId.make("lando"),
    services: { [servicePlan.name]: servicePlan },
    metadata: {
      ...metadata,
      resolvedAt: DateTime.makeUnsafe(metadata.resolvedAt),
      source: "/srv/apps/envapp/.lando.yml",
    },
    primaryService: undefined,
  });

const containerName = (slug: string, service: string) => landoServiceContainerName(slug, service);

const makeFakeApi = () => {
  const calls: EngineHttpRequest[] = [];
  const created = new Set<string>();
  const networks = new Map<string, { readonly Id: string }>();

  const api: PodmanApiClient = {
    info: Effect.succeed({}),
    ping: Effect.succeed(undefined),
    request: (request) =>
      Effect.sync((): EngineHttpResponse => {
        calls.push(request);

        const networkCreate = decodeNetworkCreate(request);
        if (networkCreate !== undefined) {
          networks.set(networkCreate.Name, { Id: `${networkCreate.Name}-id`, ...networkCreate });
          return { status: 201, body: "{}" };
        }
        if (request.method === "GET" && request.path.startsWith("/networks/")) {
          const reference = decodeURIComponent(request.path.slice("/networks/".length));
          const name = [...networks].find(([, network]) => network.Id === reference)?.[0] ?? reference;
          const network = networks.get(name);
          return { status: network === undefined ? 404 : 200, body: JSON.stringify(network ?? {}) };
        }
        if (request.method === "DELETE" && request.path.startsWith("/networks/")) {
          const reference = decodeURIComponent(request.path.slice("/networks/".length));
          const name = [...networks].find(([, network]) => network.Id === reference)?.[0] ?? reference;
          networks.delete(name);
          return { status: 204, body: "" };
        }
        if (request.method === "GET" && request.path === "/exec/exec-1/json") {
          return { status: 200, body: JSON.stringify({ ExitCode: 0 }) };
        }
        if (
          request.method === "GET" &&
          request.path.startsWith("/containers/") &&
          request.path.endsWith("/json")
        ) {
          const containerMatch = request.path.match(/^\/containers\/([^/]+)\/json/u);
          if (containerMatch === null) {
            return { status: 500, body: "bad json route" };
          }
          const name = decodeURIComponent(containerMatch[1] ?? "");
          if (!created.has(name)) {
            return { status: 404, body: "" };
          }
          return {
            status: 200,
            body: JSON.stringify({ Id: name, State: { Running: true, Status: "running" } }),
          };
        }
        if (request.method === "POST" && request.path.startsWith("/containers/create")) {
          const createdName = new URL(`http://localhost${request.path}`).searchParams.get("name") ?? "";
          created.add(createdName);
          return { status: 201, body: "{}" };
        }
        if (
          request.method === "POST" &&
          request.path.startsWith("/containers/") &&
          request.path.endsWith("/exec")
        ) {
          return { status: 201, body: JSON.stringify({ Id: "exec-1" }) };
        }
        if (request.method === "POST" && request.path.endsWith("/start")) {
          return { status: 204, body: "" };
        }
        if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
          return { status: 200, body: "[]" };
        }
        return { status: 500, body: `unexpected ${request.method} ${request.path}` };
      }),
    stream: (request) => {
      calls.push(request);
      return Stream.empty;
    },
  };

  installSupervisedExecFixture(api);
  return { api, calls };
};

describe("provider-lando exec env contract", () => {
  test("plan.environment from service-lando is wired into the container Env at create time so exec inherits it", async () => {
    const servicePlan = await planNodeService();
    const plan = buildPlan(servicePlan);
    const fake = makeFakeApi();

    await Effect.runPromise(bringUp(plan, { api: fake.api, ...supervisedExecFixtureOptions(fake.api) }));

    const createCall = fake.calls.find(
      (call) =>
        call.method === "POST" &&
        call.path.startsWith("/containers/create") &&
        new URL(`http://localhost${call.path}`).searchParams.get("name") ===
          containerName(plan.slug, String(servicePlan.name)),
    );
    expect(createCall).toBeDefined();
    const envArray = (createCall?.body as { Env?: ReadonlyArray<string> } | undefined)?.Env ?? [];
    const envMap = new Map(envArray.map((entry) => entry.split("=", 2) as [string, string]));

    expect(envMap.get("LANDO")).toBe("ON");
    expect(envMap.get("LANDO_APP_NAME")).toBe("envapp");
    expect(envMap.get("LANDO_PROJECT")).toBe("envapp");
    expect(envMap.get("LANDO_APP_KIND")).toBe("user");
    expect(envMap.get("LANDO_APP_ROOT")).toBe("/app");
    expect(envMap.get("LANDO_PROJECT_MOUNT")).toBe("/app");
    expect(envMap.get("LANDO_SERVICE_API")).toBe("4");
    expect(envMap.get("LANDO_SERVICE_NAME")).toBe("web");
    expect(envMap.get("LANDO_SERVICE_TYPE")).toBe("node:lts");
    expect(envMap.get("LANDO_HOST_OS")).toBe(host.os);
    expect(envMap.get("LANDO_HOST_USER")).toBe(host.user);
    expect(envMap.get("LANDO_HOST_UID")).toBe(host.uid);
    expect(envMap.get("LANDO_HOST_GID")).toBe(host.gid);
    expect(envMap.get("LANDO_HOST_HOME")).toBe(host.home);
  });

  test("exec propagates command.env so tooling-supplied LANDO_* values reach the executed command", async () => {
    const servicePlan = await planNodeService();
    const plan = buildPlan(servicePlan);
    const fake = makeFakeApi();

    await Effect.runPromise(bringUp(plan, { api: fake.api, ...supervisedExecFixtureOptions(fake.api) }));

    const commandEnv: Record<string, string> = {
      LANDO_PLUGIN_TOOLING_VAR: "ok",
      LANDO_APP_NAME: "envapp",
    };

    await Effect.runPromise(
      exec(
        plan,
        { app: plan.id, service: servicePlan.name },
        { command: ["printenv", "LANDO_PLUGIN_TOOLING_VAR"], env: commandEnv },
        { api: fake.api, ...supervisedExecFixtureOptions(fake.api) },
      ),
    );

    const execCreate = fake.calls.find((call) => call.method === "POST" && call.path.endsWith("/exec"));
    expect(execCreate).toBeDefined();
    const execBody = execCreate?.body as { Env?: ReadonlyArray<string> } | undefined;
    expect(execBody?.Env).toContain("LANDO_PLUGIN_TOOLING_VAR=ok");
    expect(execBody?.Env).toContain("LANDO_APP_NAME=envapp");
  });
});
