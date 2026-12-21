import { describe, expect, test } from "bun:test";
import { LandofileShape, ServiceName } from "@lando/sdk/schema";
import { Schema } from "effect";

import { tcpProbe } from "../src/services/_tcp-probe.ts";
import { VALKEY_FEATURE_ID, valkeyServiceFeature, valkeyServiceType } from "../src/services/valkey.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { firstEndpointPort } from "./support/endpoint.ts";

const metadata = {
  resolvedAt: "2026-05-28T00:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const planValkeyService = async (serviceDefinition: Record<string, unknown>) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { cache: serviceDefinition },
  });
  const service = landofile.services?.[ServiceName.make("cache")];
  if (service === undefined) throw new Error("cache service missing");

  return composeServicePlan({
    serviceType: valkeyServiceType,
    service,
    appRoot: "/srv/apps/myapp",
    appName: "myapp",
    serviceName: "cache",
    metadata,
    featureOverrides: new Map([[VALKEY_FEATURE_ID, valkeyServiceFeature]]),
  });
};

describe("valkey ServiceType", () => {
  test("plans a default Valkey service with persistent data volume and TCP endpoint", async () => {
    const plan = await planValkeyService({ type: "valkey" });

    expect(plan.type).toBe("valkey");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "valkey/valkey:8" });
    expect(plan.command).toEqual(["valkey-server", "--appendonly", "yes", "--port", "6379"]);
    const volumes = plan.mounts.filter((mount) => mount.type === "volume");
    expect(volumes).toHaveLength(1);
    expect(volumes[0]?.store).toBe("lando-myapp--cache--valkey-data");
    expect(String(volumes[0]?.target)).toBe("/data");
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 6379, protocol: "tcp", name: "cache", primary: true },
    ]);
    expect(serviceAppMount(plan)).toBeUndefined();
  });

  test("respects image, port, and command overrides", async () => {
    const plan = await planValkeyService({
      type: "valkey",
      image: "valkey/valkey:7",
      port: 16379,
      command: ["valkey-server", "--maxmemory", "256mb"],
    });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "valkey/valkey:7" });
    expect(plan.command).toEqual(["valkey-server", "--maxmemory", "256mb"]);
    expect(firstEndpointPort(plan)).toBe(16379);
  });

  test("default command tracks the overridden port", async () => {
    const plan = await planValkeyService({ type: "valkey", port: 16379 });

    expect(plan.command).toEqual(["valkey-server", "--appendonly", "yes", "--port", "16379"]);
  });

  test("includes a TCP healthcheck on the default port", async () => {
    const plan = await planValkeyService({ type: "valkey" });

    expect(plan.healthcheck).toEqual({
      kind: "tcp",
      target: { port: 6379, transport: "tcp", names: [], primary: false },
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
      startPeriodSeconds: 30,
    });
  });

  test("TCP healthcheck tracks the overridden port", async () => {
    const plan = await planValkeyService({ type: "valkey", port: 16379 });

    expect(firstEndpointPort(plan)).toBe(16379);
    expect(plan.healthcheck).toEqual(tcpProbe(16379, 30));
  });

  test("user environment variables merge into the plan environment", async () => {
    const plan = await planValkeyService({
      type: "valkey",
      environment: { EXTRA_VAR: "extra" },
    });

    expect(plan.environment).toMatchObject({ EXTRA_VAR: "extra" });
  });

  test("leaves authored dependencies for planner normalization while preserving optional process fields", async () => {
    const plan = await planValkeyService({
      type: "valkey",
      depends_on: ["db"],
      entrypoint: ["docker-entrypoint.sh"],
      working_dir: "/data",
      user: "valkey",
    });

    expect(plan.dependsOn).toEqual([]);
    expect(plan.entrypoint).toEqual(["docker-entrypoint.sh"]);
    expect(String(plan.workingDirectory)).toBe("/data");
    expect(plan.user).toBe("valkey");
  });
});

import { serviceAppMount } from "@lando/sdk/schema";
