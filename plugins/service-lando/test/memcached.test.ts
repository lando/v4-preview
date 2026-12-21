import { describe, expect, test } from "bun:test";
import { LandofileShape, ServiceName } from "@lando/sdk/schema";
import { Schema } from "effect";

import { tcpProbe } from "../src/services/_tcp-probe.ts";
import {
  MEMCACHED_FEATURE_ID,
  memcachedServiceFeature,
  memcachedServiceType,
} from "../src/services/memcached.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { firstEndpointPort } from "./support/endpoint.ts";

const metadata = {
  resolvedAt: "2026-05-28T00:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const planMemcachedService = async (serviceDefinition: Record<string, unknown>) => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { cache: serviceDefinition },
  });
  const service = landofile.services?.[ServiceName.make("cache")];
  if (service === undefined) throw new Error("cache service missing");

  return composeServicePlan({
    serviceType: memcachedServiceType,
    service,
    appRoot: "/srv/apps/myapp",
    appName: "myapp",
    serviceName: "cache",
    metadata,
    featureOverrides: new Map([[MEMCACHED_FEATURE_ID, memcachedServiceFeature]]),
  });
};

describe("memcached ServiceType", () => {
  test("plans a default in-memory Memcached service with a TCP endpoint", async () => {
    const plan = await planMemcachedService({ type: "memcached" });

    expect(plan.type).toBe("memcached");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "memcached:1.6" });
    expect(plan.command).toEqual(["memcached", "-p", "11211"]);
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 11211, protocol: "tcp", name: "cache", primary: true },
    ]);
    expect(plan.mounts.filter((mount) => mount.type === "volume")).toEqual([]);
    expect(serviceAppMount(plan)).toBeUndefined();
  });

  test("respects image, port, and command overrides", async () => {
    const plan = await planMemcachedService({
      type: "memcached",
      image: "memcached:1.6-bookworm",
      port: 21211,
      command: ["memcached", "-m", "128"],
    });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "memcached:1.6-bookworm" });
    expect(firstEndpointPort(plan)).toBe(21211);
    expect(plan.command).toEqual(["memcached", "-m", "128"]);
  });

  test("default command tracks the overridden port", async () => {
    const plan = await planMemcachedService({ type: "memcached", port: 21211 });

    expect(plan.command).toEqual(["memcached", "-p", "21211"]);
  });

  test("includes a TCP healthcheck on port 11211", async () => {
    const plan = await planMemcachedService({ type: "memcached" });

    expect(plan.healthcheck).toEqual({
      kind: "tcp",
      target: { port: 11211, transport: "tcp", names: [], primary: false },
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
      startPeriodSeconds: 30,
    });
  });

  test("TCP healthcheck tracks the overridden port", async () => {
    const plan = await planMemcachedService({ type: "memcached", port: 21211 });

    expect(firstEndpointPort(plan)).toBe(21211);
    expect(plan.healthcheck).toEqual(tcpProbe(21211, 30));
  });

  test("user environment variables merge into the plan environment", async () => {
    const plan = await planMemcachedService({
      type: "memcached",
      environment: { EXTRA_VAR: "extra" },
    });

    expect(plan.environment).toMatchObject({ EXTRA_VAR: "extra" });
  });

  test("leaves authored dependencies for planner normalization while preserving optional process fields", async () => {
    const plan = await planMemcachedService({
      type: "memcached",
      depends_on: ["db"],
      entrypoint: ["docker-entrypoint.sh"],
      working_dir: "/tmp",
      user: "memcache",
    });

    expect(plan.dependsOn).toEqual([]);
    expect(plan.entrypoint).toEqual(["docker-entrypoint.sh"]);
    expect(String(plan.workingDirectory)).toBe("/tmp");
    expect(plan.user).toBe("memcache");
  });
});

import { serviceAppMount } from "@lando/sdk/schema";
