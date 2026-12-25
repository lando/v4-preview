import { describe, expect, test } from "bun:test";
import { LandofileShape, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Effect, Result, Schema } from "effect";

import {
  SOLR_CONFIG_TARGET,
  SOLR_FEATURE_ID,
  solr9ServiceType,
  solrServiceFeature,
  solrServiceType,
} from "../src/services/solr.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { firstEndpointPort } from "./support/endpoint.ts";

const metadata = {
  resolvedAt: "2026-05-28T00:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const solrFeatureOverrides = new Map([[SOLR_FEATURE_ID, solrServiceFeature]]);

const planSolrService = async (
  serviceDefinition: Record<string, unknown>,
  serviceType: ServiceType = solr9ServiceType,
): Promise<ServicePlan> => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { search: serviceDefinition },
  });
  const service = landofile.services?.[ServiceName.make("search")];
  if (service === undefined) throw new Error("search service missing");

  return composeServicePlan({
    serviceType,
    service,
    appRoot: "/srv/apps/myapp",
    appName: "myapp",
    serviceName: "search",
    metadata,
    featureOverrides: solrFeatureOverrides,
  });
};

describe("solr ServiceType", () => {
  test.each([
    ["solr:9", solr9ServiceType],
    ["solr", solrServiceType],
  ])("plans a default %s service with persistent data volume and HTTP endpoint", async (_id, serviceType) => {
    const plan = await planSolrService({ type: "solr" }, serviceType);

    expect(plan.type).toBe("solr");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "solr:9" });
    expect(plan.command).toEqual(["solr-foreground", "-p", "8983"]);
    const volumes = plan.mounts.filter((mount) => mount.type === "volume");
    expect(volumes).toHaveLength(1);
    expect(volumes[0]?.store).toBe("lando-myapp--search--solr-data");
    expect(String(volumes[0]?.target)).toBe("/var/solr");
    expect(volumes[0]?.readOnly).toBe(false);
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 8983, protocol: "http", name: "search", primary: true },
    ]);
  });

  test("respects image, port, and command overrides", async () => {
    const plan = await planSolrService({
      type: "solr",
      image: "solr:8",
      port: 18983,
      command: ["solr-foreground", "-p", "18983"],
    });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "solr:8" });
    expect(plan.command).toEqual(["solr-foreground", "-p", "18983"]);
    expect(firstEndpointPort(plan)).toBe(18983);
  });

  test("default command tracks the overridden port", async () => {
    const plan = await planSolrService({ type: "solr", port: 18983 });

    expect(plan.command).toEqual(["solr-foreground", "-p", "18983"]);
    expect(firstEndpointPort(plan)).toBe(18983);
  });

  test.each([
    "solr:10",
    "registry.example/search:stable",
    `registry.example/search@sha256:${"a".repeat(64)}`,
  ])("without cores %s retains the runtime's default mode", async (image) => {
    const plan = await planSolrService({ type: "solr", image });

    expect(plan.artifact).toEqual({ kind: "ref", ref: image });
    expect(plan.command).toEqual(["solr-foreground", "-p", "8983"]);
  });

  test("includes a curl-based command healthcheck on the system info endpoint", async () => {
    const plan = await planSolrService({ type: "solr" });

    expect(plan.healthcheck).toEqual({
      kind: "command",
      command: ["bash", "-c", "curl -sf http://localhost:8983/solr/admin/info/system"],
      intervalSeconds: 15,
      timeoutSeconds: 10,
      retries: 5,
      startPeriodSeconds: 60,
    });
  });

  test("healthcheck command tracks the overridden port", async () => {
    const plan = await planSolrService({ type: "solr", port: 18983 });

    expect(plan.healthcheck?.command).toEqual([
      "bash",
      "-c",
      "curl -sf http://localhost:18983/solr/admin/info/system",
    ]);
  });

  test("with a single cores entry the command uses precreate-core before solr-foreground", async () => {
    const plan = await planSolrService({ type: "solr", cores: ["gettingstarted"] });

    expect(plan.command).toEqual([
      "bash",
      "-c",
      expect.any(String),
      "lando-solr-precreate",
      "8983",
      "gettingstarted",
    ]);
  });

  test("with multiple cores entries the command chains all precreate-core calls", async () => {
    const plan = await planSolrService({ type: "solr", cores: ["core1", "core2"] });

    expect(plan.command).toEqual([
      "bash",
      "-c",
      expect.any(String),
      "lando-solr-precreate",
      "8983",
      "core1",
      "core2",
    ]);
  });

  test("cores command uses the overridden port in solr-foreground invocation", async () => {
    const plan = await planSolrService({ type: "solr", cores: ["mycore"], port: 18983 });

    expect(plan.command).toEqual([
      "bash",
      "-c",
      expect.any(String),
      "lando-solr-precreate",
      "18983",
      "mycore",
    ]);
  });

  test.each([["bad core"], ["bad;core"], ["bad$(core)"], ["bad`core`"], ["bad\ncore"]])(
    "rejects unsafe core name %p",
    async (core) => {
      const rejection = await planSolrService({ type: "solr", cores: [core] }).then(
        () => undefined,
        (cause: unknown) => cause,
      );

      expect(rejection).toBeInstanceOf(Error);
      expect(rejection).toMatchObject({
        issues: [
          {
            path: ["cores", 0],
            message: `${JSON.stringify(core)} is not a usable Solr core directory name.`,
            suggestion: expect.stringContaining("Rename the core"),
          },
        ],
      });
    },
  );

  test.each([["."], [".."], ["a/b"], ["a\\b"], ["../escape"], ["nested/core"]])(
    "rejects core name %p that could escape the data directory",
    async (core) => {
      const rejection = await planSolrService({ type: "solr", cores: [core] }).then(
        () => undefined,
        (cause: unknown) => cause,
      );

      expect(rejection).toBeInstanceOf(Error);
      expect(rejection).toMatchObject({
        issues: [
          {
            path: ["cores", 0],
            message: `${JSON.stringify(core)} is not a usable Solr core directory name.`,
            suggestion: expect.stringContaining("Rename the core"),
          },
        ],
      });
    },
  );

  test.each([["a.b"], ["a...b"]])(
    "accepts dotted core name %p and keeps its existing quoting",
    async (core) => {
      const plan = await planSolrService({ type: "solr", cores: [core] });

      expect(plan.command).toEqual(["bash", "-c", expect.any(String), "lando-solr-precreate", "8983", core]);
    },
  );

  test.each([
    ["solr:9", solr9ServiceType],
    ["solr", solrServiceType],
  ])("%s refuses an unsafe core before any command is generated", async (id, serviceType) => {
    const outcome = await Effect.runPromise(
      Effect.result(
        serviceType.resolve({
          appName: "myapp",
          name: "search",
          service: { type: "solr", cores: ["ok", ".."], command: ["solr-foreground"] },
          appRoot: "/srv/apps/myapp",
          metadata,
        }),
      ),
    );

    expect(Result.isFailure(outcome)).toBe(true);
    if (Result.isFailure(outcome)) {
      if (outcome.failure._tag !== "ServiceTypeError") throw new Error("expected ServiceTypeError");
      expect(outcome.failure.serviceType).toBe(id);
      expect(outcome.failure.issues).toEqual([
        {
          path: ["cores", 1],
          message: '".." is not a usable Solr core directory name.',
          suggestion:
            'Use letters, numbers, dots, underscores, and dashes. "." and ".." are reserved, and "/" and "\\" are not allowed. Rename the core to a plain directory name.',
        },
      ]);
    }
  });

  test("explicit command override is respected even when cores are configured", async () => {
    const plan = await planSolrService({
      type: "solr",
      image: "solr:10",
      cores: ["mycore"],
      command: ["solr-foreground", "-p", "8983"],
    });

    expect(plan.command).toEqual(["solr-foreground", "-p", "8983"]);
  });

  test("user environment variables merge into the plan environment", async () => {
    const plan = await planSolrService({
      type: "solr",
      environment: { EXTRA_VAR: "extra" },
    });

    expect(plan.environment).toMatchObject({ EXTRA_VAR: "extra" });
  });

  test("cores without configFiles.dir use precreation without a config overlay", async () => {
    const plan = await planSolrService({ type: "solr", cores: ["a", "b"] });

    expect(plan.command).toEqual([
      "bash",
      "-c",
      expect.any(String),
      "lando-solr-precreate",
      "8983",
      "a",
      "b",
    ]);
    expect(plan.mounts.some((m) => String(m.target) === SOLR_CONFIG_TARGET)).toBe(false);
  });

  test("configFiles.dir mounts the app-relative directory read-only at SOLR_CONFIG_TARGET", async () => {
    const plan = await planSolrService({
      type: "solr",
      configFiles: { dir: "solr/conf" },
    });

    expect(plan.mounts).toContainEqual({
      origin: "service",
      type: "bind",
      source: "/srv/apps/myapp/solr/conf",
      relativeTo: "app",
      target: SOLR_CONFIG_TARGET,
      readOnly: true,
      realization: "passthrough",
    });
    expect(plan.command).toEqual(["solr-foreground", "-p", "8983"]);
  });

  test("configFiles.dir with cores copies conf into each core before solr-foreground", async () => {
    const plan = await planSolrService({
      type: "solr",
      cores: ["a", "b"],
      configFiles: { dir: "solr/conf" },
    });

    expect(plan.mounts).toContainEqual({
      origin: "service",
      type: "bind",
      source: "/srv/apps/myapp/solr/conf",
      relativeTo: "app",
      target: SOLR_CONFIG_TARGET,
      readOnly: true,
      realization: "passthrough",
    });
    expect(plan.command).toEqual([
      "bash",
      "-c",
      expect.any(String),
      "lando-solr-precreate",
      "8983",
      "a",
      "b",
    ]);
  });

  test("authored command wins even when configFiles.dir is set", async () => {
    const plan = await planSolrService({
      type: "solr",
      image: "solr:10",
      cores: ["mycore"],
      configFiles: { dir: "solr/conf" },
      command: ["solr-foreground", "-p", "8983"],
    });

    expect(plan.command).toEqual(["solr-foreground", "-p", "8983"]);
    expect(plan.mounts).toContainEqual({
      origin: "service",
      type: "bind",
      source: "/srv/apps/myapp/solr/conf",
      relativeTo: "app",
      target: SOLR_CONFIG_TARGET,
      readOnly: true,
      realization: "passthrough",
    });
  });
});
