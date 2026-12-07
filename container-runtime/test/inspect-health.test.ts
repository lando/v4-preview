import { beforeEach, describe, expect, test } from "bun:test";
import { makeRedactionService } from "@lando/redaction/service";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type PlanMetadata,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { DateTime, Effect } from "effect";

import type { EngineHttpApi, EngineHttpResponse } from "../src/engine-api.ts";
import { inspectBindSources, inspectNetworkNames } from "../src/podman/bring-up-recreate.ts";
import { inspect } from "../src/podman/inspect.ts";

const ctx = {
  providerId: "podman",
  remediation: "Run `lando setup` and retry.",
  env: {},
  get redactor() {
    return Effect.runSync(fixtureRedaction.forProfile("secrets"));
  },
} as const;

let fixtureRedaction = makeRedactionService();
beforeEach(() => {
  fixtureRedaction = makeRedactionService();
});
const providerId = ProviderId.make("lando");
const appId = AppId.make("healthapp");
const appRoot = AbsolutePath.make("/tmp/lando-health-app");
const serviceName = ServiceName.make("web");
const target = { app: appId, service: serviceName };
const metadata: PlanMetadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-14T00:00:00Z"),
  source: "inspect-health.test",
  runtime: 4,
};

const service: ServicePlan = {
  name: serviceName,
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "node:22-alpine" },
  command: ["node", "-e", "setInterval(() => {}, 1000)"],
  environment: {},
  mounts: [
    {
      type: "bind",
      source: appRoot,
      target: PortablePath.make("/app"),
      readOnly: false,
      realization: "passthrough",
      role: "app",
      excludes: [],
      includes: [],
    },
  ],
  endpoints: [{ kind: "internal", port: 31080, protocol: "http", name: "http" }],
  routes: [],
  dependsOn: [],
  hostAliases: [],
  metadata,
  extensions: {},
};

const plan: AppPlan = {
  id: appId,
  name: "Health App",
  slug: "healthapp",
  root: appRoot,
  provider: providerId,
  services: { [service.name]: service },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
};

const inspectBody = (health?: string): string =>
  JSON.stringify({
    Id: "lando-healthapp--web-id",
    Image: "sha256:runtime-image",
    State: {
      Running: true,
      Status: "running",
      ExitCode: 0,
      StartedAt: "2026-05-14T00:00:01Z",
      ...(health === undefined ? {} : { Health: { Status: health } }),
    },
  });

const stoppedInspectBody = (health?: string): string =>
  JSON.stringify({
    Id: "lando-healthapp--web-id",
    State: {
      Running: false,
      Status: "exited",
      ExitCode: 17,
      StartedAt: "2026-05-14T00:00:01Z",
      ...(health === undefined ? {} : { Health: { Status: health } }),
    },
  });

const apiFromResponses = (responses: ReadonlyArray<EngineHttpResponse>) => {
  const firstResponse = responses[0];
  if (firstResponse === undefined) throw new TypeError("at least one Podman response is required");
  let calls = 0;
  const api: EngineHttpApi = {
    request: () =>
      Effect.sync(() => {
        const response = responses[Math.min(calls, responses.length - 1)] ?? firstResponse;
        calls += 1;
        return response;
      }),
  };
  return { api, calls: () => calls };
};

const apiWithHealth = (health?: string) => apiFromResponses([{ status: 200, body: inspectBody(health) }]);

describe("podman inspect health", () => {
  test.each<Readonly<Record<string, string>> | undefined>([
    undefined,
    {},
    { "dev.lando.create-config": "v1:observed" },
  ])("exposes actual config labels, including known missing labels: %j", async (labels) => {
    // Given a real-shaped inspect response, not desired labels.
    const fake = apiFromResponses([
      {
        status: 200,
        body: JSON.stringify({
          State: { Running: true },
          Config: { Labels: labels },
        }),
      },
    ]);
    // When the runtime observation is decoded.
    const info = await Effect.runPromise(inspect(plan, target, { api: fake.api, ctx }));
    // Then known absence stays distinguishable from unavailable custom metadata.
    expect(info.labels).toEqual(labels ?? {});
  });
  test("preserves an engine restart observation without a placeholder exit code", async () => {
    const fake = apiFromResponses([
      {
        status: 200,
        body: JSON.stringify({
          State: { Running: false, Status: "restarting", ExitCode: 0 },
        }),
      },
    ]);
    const observed = await Effect.runPromise(inspect(plan, target, { api: fake.api, ctx }));
    expect(observed.status).toBe("restarting");
    expect(observed).not.toHaveProperty("exitCode");
  });
  test("omits placeholder exit zero for a never-started created container", async () => {
    const fake = apiFromResponses([
      {
        status: 200,
        body: JSON.stringify({
          State: { Running: false, Status: "created", ExitCode: 0 },
        }),
      },
    ]);
    const observed = await Effect.runPromise(inspect(plan, target, { api: fake.api, ctx }));
    expect(observed.status).not.toBe("running");
    expect(observed).not.toHaveProperty("exitCode");
  });
  test("omits the engine's placeholder exit code for a running unhealthy container", async () => {
    const fake = apiWithHealth("unhealthy");
    const observed = await Effect.runPromise(inspect(plan, target, { api: fake.api, ctx }));
    expect(observed).toMatchObject({ status: "running", health: "unhealthy" });
    expect(observed).not.toHaveProperty("exitCode");
  });
  test("preserves the exited container process code", async () => {
    const fake = apiFromResponses([{ status: 200, body: stoppedInspectBody() }]);
    const observed = await Effect.runPromise(inspect(plan, target, { api: fake.api, ctx }));
    expect(observed).toMatchObject({
      status: "exited",
      exitCode: 17,
      containerId: "lando-healthapp--web-id",
    });
  });
  test("redacts runtime-registered values in a failed inspect response", async () => {
    // Given
    const canary = "opaque-inspect-canary-1261";
    Effect.runSync(fixtureRedaction.registerValues([canary]));
    const fake = apiFromResponses([
      { status: 500, body: JSON.stringify({ message: `engine said ${canary}` }) },
    ]);
    // When
    const failure = await Effect.runPromise(inspect(plan, target, { api: fake.api, ctx }).pipe(Effect.flip));
    // Then
    if (!(failure instanceof ProviderUnavailableError))
      throw new TypeError("Expected ProviderUnavailableError");
    expect(failure.details).toEqual({ service: serviceName, body: '{"message":"engine said [redacted]"}' });
    expect(failure.message).not.toContain(canary);
    expect(failure.message).toContain("HTTP 500. engine said [redacted]");
    expect(failure.operation).toBe("inspect");
    expect(failure.providerId).toBe(ctx.providerId);
  });

  test("projects observed labels without restart-preflight evidence", async () => {
    const labels = { "dev.lando.create-config": "v1:observed", unrelated: "preserved" };
    const fake = apiFromResponses([
      {
        status: 200,
        body: JSON.stringify({
          State: { Running: true },
          Config: { Labels: labels },
          Mounts: [{ Type: "bind", Source: "/observed/app", Destination: "/app" }],
          HostConfig: { PortBindings: { "31080/tcp": [{ HostIp: "127.0.0.1", HostPort: "32768" }] } },
          NetworkSettings: { Networks: { "observed-network": {} } },
        }),
      },
    ]);

    const info = await Effect.runPromise(inspect(plan, target, { api: fake.api, ctx }));

    expect(info.labels).toEqual(labels);
    expect(info).not.toHaveProperty("publishFingerprint");
    expect(info).not.toHaveProperty("bindSources");
    expect(info).not.toHaveProperty("networkNames");
  });

  test.each([
    { fields: {}, bindSources: undefined, networkNames: undefined },
    {
      fields: { Mounts: null, NetworkSettings: { Networks: null } },
      bindSources: undefined,
      networkNames: undefined,
    },
    { fields: { Mounts: [], NetworkSettings: { Networks: {} } }, bindSources: {}, networkNames: [] },
  ])(
    "distinguishes unavailable inspect fields from known-empty attachments: $fields",
    ({ fields, bindSources, networkNames }) => {
      expect(inspectBindSources(fields)).toEqual(bindSources);
      expect(inspectNetworkNames(fields)).toEqual(networkNames);
    },
  );

  test("observes publications from inspect and includes the app root", async () => {
    // Given
    const fake = apiFromResponses([
      {
        status: 200,
        body: JSON.stringify({
          State: { Running: true, Status: "running" },
          NetworkSettings: {
            Ports: { "31080/tcp": [{ HostIp: "0.0.0.0", HostPort: "32768" }] },
          },
        }),
      },
    ]);

    // When
    const info = await Effect.runPromise(inspect(plan, target, { api: fake.api, ctx }));

    // Then
    expect(info.appRoot).toBe(appRoot);
    expect(info.publications).toEqual({
      status: "present",
      bindings: [{ port: 31080, transport: "tcp", bindAddress: "0.0.0.0", hostPort: 32768 }],
    });
  });

  test("includes the app root when the inspected container is absent", async () => {
    // Given
    const fake = apiFromResponses([{ status: 404, body: "{}" }]);

    // When
    const info = await Effect.runPromise(inspect(plan, target, { api: fake.api, ctx }));

    // Then
    expect(info.appRoot).toBe(appRoot);
    expect(info.publications).toEqual({ status: "missing" });
  });

  test.each(["healthy", "starting", "unhealthy"])(
    "maps Podman State.Health.Status=%s onto ServiceRuntimeInfo.health",
    async (health) => {
      const fake = apiWithHealth(health);

      const info = await Effect.runPromise(inspect(plan, target, { api: fake.api, ctx }));

      expect(info.health).toBe(health);
    },
  );

  test("leaves health undefined when Podman inspect has no Health field", async () => {
    const fake = apiWithHealth();

    const info = await Effect.runPromise(inspect(plan, target, { api: fake.api, ctx }));

    expect(info.health).toBeUndefined();
    expect(info.status).toBe("running");
    expect(info.imageIdentity).toBe("sha256:runtime-image");
  });

  test("leaves health undefined when Podman health status is malformed", async () => {
    const fake = apiWithHealth("weird");

    const info = await Effect.runPromise(inspect(plan, target, { api: fake.api, ctx }));

    expect(info.health).toBeUndefined();
  });

  test("tags a failed inspect with the caller provider id and remediation", async () => {
    // Given an engine that rejects the inspect request
    const fake = apiFromResponses([{ status: 500, body: JSON.stringify({ message: "boom" }) }]);

    // When
    const error = await Effect.runPromise(inspect(plan, target, { api: fake.api, ctx }).pipe(Effect.flip));

    // Then
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error).toMatchObject({ _tag: "ProviderUnavailableError", providerId: "podman" });
    expect(error.remediation).toBe(ctx.remediation);
  });

  test("tags a missing-api failure with the caller provider id", async () => {
    // Given no engine API client
    // When
    const error = await Effect.runPromise(inspect(plan, target, { ctx }).pipe(Effect.flip));

    // Then
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error).toMatchObject({ _tag: "ProviderUnavailableError", providerId: "podman" });
    expect(error.message).toContain("provider-podman");
  });
});
