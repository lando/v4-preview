import { describe, expect, test } from "bun:test";
import { ServiceTypeError } from "@lando/sdk/errors";
import { LandofileShape, type ServiceConfig, ServiceName, type ServicePlan } from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Schema } from "effect";

import {
  GO_FEATURE_ID,
  SUPPORTED_GO_FRAMEWORKS,
  SUPPORTED_GO_VERSIONS,
  goServiceFeature,
  makeGoServiceType,
} from "../src/services/go.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const metadata = {
  resolvedAt: "2026-05-27T20:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const APP_ROOT = "/srv/apps/myapp";
const featureOverrides = new Map([[GO_FEATURE_ID, goServiceFeature]]);
const go126ServiceType = makeGoServiceType("1.26");
const go127ServiceType = makeGoServiceType("1.27");

const decodeService = (raw: unknown): ServiceConfig => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { web: raw },
  });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return service;
};

const composeGoPlan = (serviceType: ServiceType, raw: unknown, appRoot = APP_ROOT): Promise<ServicePlan> =>
  composeServicePlan({
    serviceType,
    service: decodeService(raw),
    appRoot,
    appName: "myapp",
    serviceName: "web",
    metadata,
    featureOverrides,
  });

const expectRejectsToThrow = async (promise: Promise<unknown>, pattern: RegExp): Promise<void> => {
  let rejected = false;
  await promise.then(
    () => undefined,
    (error: unknown) => {
      rejected = true;
      const message =
        error instanceof ServiceTypeError
          ? [error.message, ...(error.issues ?? []).map((issue) => issue.suggestion ?? "")].join(" ")
          : error instanceof Error
            ? error.message
            : String(error);
      expect(message).toMatch(pattern);
    },
  );
  expect(rejected).toBe(true);
};

describe("go ServiceType — supported versions and frameworks", () => {
  test("exposes 1.26 and 1.27 as the supported go versions", () => {
    expect([...SUPPORTED_GO_VERSIONS]).toEqual(["1.26", "1.27"]);
  });

  test("exposes no built-in go framework presets", () => {
    expect([...SUPPORTED_GO_FRAMEWORKS]).toEqual([]);
  });
});

describe("go:1.26 ServiceType", () => {
  test("plans a default Go 1.26 web service with port 8080 defaults", async () => {
    const plan = await composeGoPlan(go126ServiceType, { type: "go:1.26" });

    expect(plan.type).toBe("go:1.26");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "golang:1.26" });
    expect(String(plan.workingDirectory)).toBe("/app");

    expect(String(serviceAppMount(plan)?.source)).toBe(APP_ROOT);
    expect(String(serviceAppMount(plan)?.target)).toBe("/app");
    expect(serviceAppMount(plan)?.readOnly).toBe(false);

    expect(
      plan.mounts.filter(
        (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
      ),
    ).toEqual([]);

    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 8080, protocol: "http", name: "web", primary: true },
    ]);

    expect(plan.healthcheck).toBeUndefined();

    expect(plan.environment).toMatchObject({
      LANDO: "ON",
      LANDO_APP_NAME: "myapp",
      LANDO_APP_KIND: "user",
      LANDO_APP_ROOT: "/app",
      LANDO_PROJECT: "myapp",
      LANDO_PROJECT_MOUNT: "/app",
      LANDO_SERVICE_API: "4",
      LANDO_SERVICE_NAME: "web",
      LANDO_SERVICE_TYPE: "go:1.26",
      GOPATH: "/go",
      GOCACHE: "/root/.cache/go-build",
      CGO_ENABLED: "0",
    });

    expect(plan.extensions["lando-service-go"]).toEqual({
      version: "1.26",
      port: 8080,
    });
  });

  test("derives appName from appRoot basename when no explicit appName is provided", async () => {
    const plan = await composeServicePlan({
      serviceType: go126ServiceType,
      service: decodeService({ type: "go:1.26" }),
      appRoot: "/srv/apps/anotherapp",
      serviceName: "web",
      metadata,
      featureOverrides,
    });

    expect(plan.environment.PORT).toBe("8080");
    expect(plan.environment.LANDO_APP_NAME).toBe("anotherapp");
    expect(plan.environment.LANDO_PROJECT).toBe("anotherapp");
  });

  test("user environment overrides go defaults but cannot override LANDO_*", async () => {
    const plan = await composeGoPlan(go126ServiceType, {
      type: "go:1.26",
      environment: { CGO_ENABLED: "1", FOO: "bar" },
    });

    expect(plan.environment).toMatchObject({
      CGO_ENABLED: "1",
      FOO: "bar",
      LANDO_PROJECT: "myapp",
    });
  });

  test("propagates user image override and custom port", async () => {
    const plan = await composeGoPlan(go126ServiceType, {
      type: "go:1.26",
      image: "registry.example.com/golang:1.26-custom",
      port: 9090,
    });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "registry.example.com/golang:1.26-custom" });
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 9090, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.healthcheck).toBeUndefined();
    expect(plan.extensions["lando-service-go"]).toMatchObject({ port: 9090 });
  });

  test("plan uses provider-neutral ServicePlan fields", async () => {
    const plan = await composeGoPlan(go126ServiceType, { type: "go:1.26" });

    expect(plan.extensions["lando-service-go"]).toBeDefined();
    expect(plan.artifact?.kind).toBe("ref");
    expect(plan.endpoints[0]?.protocol).toBe("http");
    expect(plan.endpoints[0]?.name).toBe("web");
    expect(plan.healthcheck).toBeUndefined();
    expect(Object.keys(plan)).not.toContain("providers");
    expect(Object.keys(plan)).not.toContain("providerInfo");
  });

  test("default command keeps the container alive so `lando go ...` tooling can exec into it", async () => {
    const plan = await composeGoPlan(go126ServiceType, { type: "go:1.26" });

    expect(plan.command).toEqual(["tail", "-f", "/dev/null"]);
  });

  test.each(["echo", "fiber", "none"])(
    "rejects authored Go framework %s with remediation",
    async (framework) => {
      await expectRejectsToThrow(
        composeGoPlan(go126ServiceType, { type: "go:1.26", framework }),
        new RegExp(`Go has no framework presets \\(got "${framework}"\\)\\.`),
      );

      await expectRejectsToThrow(
        composeGoPlan(go126ServiceType, { type: "go:1.26", framework }),
        /Remove framework:\. Lando already sets PORT for every Go service; configure port: and command: directly\./,
      );
    },
  );

  test("rejects unsupported Go versions with remediation", async () => {
    await expectRejectsToThrow(
      composeGoPlan(go126ServiceType, { type: "go:1.20" }),
      /Unsupported Go version "1.20"\./,
    );

    await expectRejectsToThrow(
      composeGoPlan(go126ServiceType, { type: "go:1.20" }),
      /Set type to one of: go:1.26, go:1.27/,
    );
  });

  test("rejects user environment that targets reserved LANDO_* keys", async () => {
    await expectRejectsToThrow(
      composeGoPlan(go126ServiceType, {
        type: "go:1.26",
        environment: { LANDO_PROJECT: "evil", FOO: "bar" },
      }),
      /reserved LANDO_\* keys.*LANDO_PROJECT/,
    );
  });
});

describe("go:1.27 ServiceType", () => {
  test("plans a default Go 1.27 web service", async () => {
    const plan = await composeGoPlan(go127ServiceType, { type: "go:1.27" });

    expect(plan.type).toBe("go:1.27");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "golang:1.27" });
    expect(plan.extensions["lando-service-go"]).toMatchObject({ version: "1.27" });
  });

  test("rejects unsupported Go versions through go:1.27 with full Go-family remediation", async () => {
    await expectRejectsToThrow(
      composeGoPlan(go127ServiceType, { type: "go:1.21" }),
      /Unsupported Go version "1.21".*Set type to one of: go:1.26, go:1.27/,
    );
  });
});

import { serviceAppMount } from "@lando/sdk/schema";
