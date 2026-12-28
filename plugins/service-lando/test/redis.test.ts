import { describe, expect, test } from "bun:test";
import { LandofileShape, ServiceConfig, ServiceName } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import { REDIS_FEATURE_ID, redisServiceFeature, redisServiceType } from "../src/services/redis.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { firstEndpointPort } from "./support/endpoint.ts";

const metadata = {
  resolvedAt: "2026-05-18T08:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

describe("redis ServiceType", () => {
  test.each([
    {},
    { persist: false },
    { password: "test-secret" },
    { persist: false, password: "test-secret" },
  ])("moves all managed Redis launcher variants for %j", async (options) => {
    const service = Schema.decodeUnknownSync(ServiceConfig)({ type: "redis", port: 16379, ...options });
    const plan = await composeServicePlan({
      serviceType: redisServiceType,
      service,
      appRoot: "/srv/apps/myapp",
      serviceName: "cache",
      metadata,
    });
    expect(plan.command?.slice(-2)).toEqual(["--port", "16379"]);
    expect(plan.healthcheck?.command).toEqual(["redis-cli", "-p", "16379", "ping"]);
    const resolution = await Effect.runPromise(
      redisServiceType.resolve({
        appName: "myapp",
        name: "cache",
        service,
        appRoot: "/srv/apps/myapp",
        metadata,
      }),
    );
    expect(resolution.tooling?.["redis-cli"]?.cmd).toEqual(["redis-cli", "-p", "16379"]);
  });

  test("passes the managed command, port included, to an authored entrypoint", async () => {
    const plan = await composeServicePlan({
      serviceType: redisServiceType,
      service: Schema.decodeUnknownSync(ServiceConfig)({
        type: "redis",
        port: 16379,
        entrypoint: ["custom-start"],
      }),
      appRoot: "/srv/apps/myapp",
      metadata,
    });
    expect(plan.entrypoint).toEqual(["custom-start"]);
    expect(plan.command).toEqual(["redis-server", "--appendonly", "yes", "--port", "16379"]);
  });

  test("plans a default Redis service with persistent data volume and append-only command", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { cache: { type: "redis" } },
    });
    const service = landofile.services?.[ServiceName.make("cache")];
    if (service === undefined) throw new Error("cache service missing");

    const plan = await composeServicePlan({
      serviceType: redisServiceType,
      service,
      appRoot: "/srv/apps/myapp",
      serviceName: "cache",
      metadata,
      featureOverrides: new Map([[REDIS_FEATURE_ID, redisServiceFeature]]),
    });

    expect(plan.type).toBe("redis");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "redis:7" });
    expect(plan.command).toEqual(["redis-server", "--appendonly", "yes"]);
    const volumes = plan.mounts.filter((mount) => mount.type === "volume");
    expect(volumes).toHaveLength(1);
    expect(volumes[0]?.store).toBe("lando-myapp--cache--redis-data");
    expect(String(volumes[0]?.target)).toBe("/data");
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 6379, protocol: "tcp", name: "cache", primary: true },
    ]);
  });

  test("respects image, port, and command overrides", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: {
        cache: {
          type: "redis",
          image: "redis:6-alpine",
          port: 16379,
          command: ["redis-server", "--maxmemory", "256mb"],
        },
      },
    });
    const service = landofile.services?.[ServiceName.make("cache")];
    if (service === undefined) throw new Error("cache service missing");

    const plan = await composeServicePlan({
      serviceType: redisServiceType,
      service,
      appRoot: "/srv/apps/myapp",
      serviceName: "cache",
      metadata,
      featureOverrides: new Map([[REDIS_FEATURE_ID, redisServiceFeature]]),
    });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "redis:6-alpine" });
    expect(plan.command).toEqual(["redis-server", "--maxmemory", "256mb"]);
    expect(firstEndpointPort(plan)).toBe(16379);
  });

  test("resolves redis-cli tooling as literal argv", async () => {
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "myapp",
      services: { cache: { type: "redis" } },
    });
    const service = landofile.services?.[ServiceName.make("cache")];
    if (service === undefined) throw new Error("cache service missing");

    const resolution = await Effect.runPromise(
      redisServiceType.resolve({
        appName: "myapp",
        name: "cache",
        service,
        appRoot: "/srv/apps/myapp",
        metadata,
      }),
    );

    expect(resolution.tooling?.["redis-cli"]).toEqual({
      service: "cache",
      cmd: ["redis-cli"],
      wrapper: true,
    });
  });

  test("sets launcher listener authority when an authored command replaces the Lando port launcher", async () => {
    const plan = await composeServicePlan({
      serviceType: redisServiceType,
      service: Schema.decodeUnknownSync(ServiceConfig)({
        type: "redis",
        port: 16379,
        command: ["redis-server", "--maxmemory", "256mb"],
      }),
      appRoot: "/srv/apps/myapp",
      metadata,
      featureOverrides: new Map([[REDIS_FEATURE_ID, redisServiceFeature]]),
    });
    expect(plan.command).toEqual(["redis-server", "--maxmemory", "256mb"]);
    expect(plan.listenerAuthority).toMatchObject({
      owner: "launcher",
      daemon: "Redis",
      setting: "--port 16379",
      port: 16379,
    });
  });

  test("omits listener authority when only an entrypoint is authored", async () => {
    const plan = await composeServicePlan({
      serviceType: redisServiceType,
      service: Schema.decodeUnknownSync(ServiceConfig)({
        type: "redis",
        port: 16379,
        entrypoint: ["custom-start"],
      }),
      appRoot: "/srv/apps/myapp",
      metadata,
      featureOverrides: new Map([[REDIS_FEATURE_ID, redisServiceFeature]]),
    });
    expect(plan.command).toEqual(["redis-server", "--appendonly", "yes", "--port", "16379"]);
    expect(plan.listenerAuthority).toBeUndefined();
  });

  test("omits listener authority when Lando owns the redis-server launcher", async () => {
    const plan = await composeServicePlan({
      serviceType: redisServiceType,
      service: Schema.decodeUnknownSync(ServiceConfig)({ type: "redis", port: 16379 }),
      appRoot: "/srv/apps/myapp",
      metadata,
      featureOverrides: new Map([[REDIS_FEATURE_ID, redisServiceFeature]]),
    });
    expect(plan.listenerAuthority).toBeUndefined();
  });
});
