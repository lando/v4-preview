import { describe, expect, test } from "bun:test";
import { ServiceTypeError } from "@lando/sdk/errors";
import {
  LandofileShape,
  ServiceConfig,
  ServiceName,
  type ServicePlan,
  serviceAppMount,
} from "@lando/sdk/schema";
import type { ServiceType } from "@lando/sdk/services";
import { Effect, Result, Schema, SchemaIssue } from "effect";

import {
  NODE_FEATURE_ID,
  VITE_ALLOWED_HOSTS_ENV,
  node22ServiceType,
  node24ServiceType,
  node26ServiceType,
  nodeLtsServiceType,
  nodeServiceFeature,
} from "../src/services/node.ts";
import { SUPPORTED_NODE_MAJORS, SUPPORTED_NODE_VERSIONS } from "../src/services/node-versions.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { recordFeatureContext } from "./support/record-feature-context.ts";

const metadata = {
  resolvedAt: "2026-05-15T08:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const APP_ROOT = "/srv/apps/myapp";
const featureOverrides = new Map([[NODE_FEATURE_ID, nodeServiceFeature]]);
const idleCommand = [
  "/usr/local/bin/node",
  "-e",
  'process.on("SIGTERM",()=>process.exit(0));process.on("SIGINT",()=>process.exit(0));setInterval(()=>{},2147483647);',
] as const;

const decodeService = (raw: unknown): ServiceConfig => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { web: raw },
  });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return service;
};

const composeNodePlan = (serviceType: ServiceType, raw: unknown): Promise<ServicePlan> =>
  composeServicePlan({
    serviceType,
    service: decodeService(raw),
    appRoot: APP_ROOT,
    appName: "myapp",
    serviceName: "web",
    metadata,
    featureOverrides,
    applyAuthoredWrappers: false,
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

describe("node ServiceType — supported versions", () => {
  test("exposes lts plus every table major as supported versions", () => {
    expect([...SUPPORTED_NODE_VERSIONS]).toEqual(["lts", "22", "24", "26"]);
    expect(SUPPORTED_NODE_MAJORS.map((entry) => String(entry.major))).toEqual(["22", "24", "26"]);
  });

  test("leaves Vite's allowed-host variable for the planner to fill instead of writing a value", async () => {
    // Given
    const { ctx, calls } = recordFeatureContext({
      serviceType: "node:lts",
      normalizedConfig: decodeService({ type: "node:lts" }),
      config: { version: "lts", globals: [] },
    });

    // When
    await Effect.runPromise(nodeServiceFeature.apply(ctx));

    // Then
    expect(calls).toContainEqual(["defaultEnvFromPrimaryRouteHostname", VITE_ALLOWED_HOSTS_ENV]);
    expect(calls.filter(([method]) => method === "addEnv").map(([, name]) => name)).not.toContain(
      VITE_ALLOWED_HOSTS_ENV,
    );
  });
});

describe("node:lts ServiceType", () => {
  test("plans a default Node LTS service", async () => {
    const plan = await composeNodePlan(nodeLtsServiceType, { type: "node:lts" });

    expect(plan.type).toBe("node:lts");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "node:26" });
    expect(String(plan.workingDirectory)).toBe("/app");
    expect(String(serviceAppMount(plan)?.source)).toBe(APP_ROOT);
    expect(String(serviceAppMount(plan)?.target)).toBe("/app");
    expect(serviceAppMount(plan)?.readOnly).toBe(false);
    expect(serviceAppMount(plan)?.excludes).toEqual(["node_modules"]);
    expect(serviceAppMount(plan)?.includes).toEqual([]);
    expect(serviceAppMount(plan)?.realization).toBe("passthrough");
    expect(
      plan.mounts.filter(
        (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
      ),
    ).toEqual([]);
    expect(plan.command).toEqual(idleCommand);
    expect(plan.entrypoint).toEqual([]);
    expect(plan.listenerAuthority).toMatchObject({ owner: "application", keepAlive: true });
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 3000, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.healthcheck).toBeUndefined();
    expect(plan.environment).toMatchObject({
      LANDO_APP_ROOT: "/app",
      LANDO_PROJECT_MOUNT: "/app",
      LANDO_SERVICE_NAME: "web",
      LANDO_SERVICE_TYPE: "node:lts",
      PORT: "3000",
    });
    expect(plan.environment.LANDO_WEBROOT).toBeUndefined();
  });

  test("propagates user overrides", async () => {
    const plan = await composeNodePlan(nodeLtsServiceType, {
      type: "node:lts",
      image: "node:22",
      command: "npm start",
      environment: { NODE_ENV: "development" },
      ports: ["3001:3000"],
    });

    expect(plan.artifact).toEqual({ kind: "ref", ref: "node:22" });
    expect(plan.command).toBe("npm start");
    expect(plan.entrypoint).toBeUndefined();
    expect(plan.listenerAuthority).not.toHaveProperty("keepAlive");
    expect(plan.environment).toMatchObject({ NODE_ENV: "development" });
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 3000, protocol: "http", name: "web", primary: true },
      {
        kind: "published",
        port: 3000,
        protocol: "http",
        name: "web",
        primary: true,
        publication: { hostPort: 3001 },
      },
    ]);
  });

  test("uses the authored service port for endpoint and PORT without inferring a healthcheck", async () => {
    // Given / When
    const plan = await composeNodePlan(nodeLtsServiceType, {
      type: "node:lts",
      port: 5173,
      command: ["npm", "run", "dev"],
    });

    // Then
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 5173, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.environment.PORT).toBe("5173");
    expect(plan.command).toEqual(["npm", "run", "dev"]);
    expect(plan.healthcheck).toBeUndefined();
  });

  test("accepts an authored PORT equal to the planned port without inferring a healthcheck", async () => {
    // Given / When
    const plan = await composeNodePlan(nodeLtsServiceType, {
      type: "node:lts",
      port: 5173,
      command: "npm start",
      environment: { PORT: "5173" },
    });

    // Then
    expect(plan.environment.PORT).toBe("5173");
    expect(plan.command).toBe("npm start");
    expect(plan.healthcheck).toBeUndefined();
  });

  test("ServiceConfig schema accepts the framework field", () => {
    const result = Schema.decodeUnknownResult(ServiceConfig)(
      { type: "node:lts", framework: "drupal" },
      {
        onExcessProperty: "error",
      },
    );

    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success.framework).toBe("drupal");
    }
  });

  test("node:lts ServiceType does not copy framework onto the plan", async () => {
    const plan = await composeNodePlan(nodeLtsServiceType, {
      type: "node:lts",
      framework: "drupal",
    });

    expect(plan.type).toBe("node:lts");
    expect("framework" in plan).toBe(false);
  });

  test("ServiceConfig still rejects unknown excess keys via strict decoding", () => {
    const result = Schema.decodeUnknownResult(ServiceConfig)(
      { type: "node:lts", nonsenseKey: "value" },
      { onExcessProperty: "error" },
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(Schema.isSchemaError(result.failure)).toBe(true);
      const issues = SchemaIssue.makeFormatterStandardSchemaV1()(result.failure.issue).issues;
      expect(issues.some((issue) => (issue.path ?? []).includes("nonsenseKey"))).toBe(true);
    }
  });

  test("plan is a valid providerExec target: long-running command + app workdir", async () => {
    const plan = await composeNodePlan(nodeLtsServiceType, { type: "node:lts" });

    expect(plan.command).toEqual(idleCommand);
    expect(plan.name).toBe(ServiceName.make("web"));
    expect(String(plan.workingDirectory)).toBe("/app");
    expect(String(serviceAppMount(plan)?.target)).toBe("/app");
  });
});

describe("node:22 ServiceType", () => {
  test("plans a default Node 22 service", async () => {
    const plan = await composeNodePlan(node22ServiceType, { type: "node:22" });

    expect(plan.type).toBe("node:22");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "node:22" });
    expect(String(plan.workingDirectory)).toBe("/app");
    expect(String(serviceAppMount(plan)?.source)).toBe(APP_ROOT);
    expect(String(serviceAppMount(plan)?.target)).toBe("/app");
    expect(serviceAppMount(plan)?.readOnly).toBe(false);
    expect(serviceAppMount(plan)?.realization).toBe("passthrough");
    expect(
      plan.mounts.filter(
        (mount) => mount.type !== "volume" && (mount.type !== "bind" || mount.role !== "app"),
      ),
    ).toEqual([]);
    expect(plan.command).toEqual(idleCommand);
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 3000, protocol: "http", name: "web", primary: true },
    ]);
    expect(plan.healthcheck).toBeUndefined();
    expect(plan.environment).toMatchObject({
      LANDO_APP_ROOT: "/app",
      LANDO_PROJECT_MOUNT: "/app",
      LANDO_SERVICE_NAME: "web",
      LANDO_SERVICE_TYPE: "node:22",
      PORT: "3000",
    });
    expect(plan.environment.LANDO_WEBROOT).toBeUndefined();
  });

  test("propagates user overrides including custom image and ports", async () => {
    const plan = await composeNodePlan(node22ServiceType, {
      type: "node:22",
      image: "node:22-alpine",
      command: "npm run dev",
      environment: { NODE_ENV: "development" },
      ports: ["3001:3000"],
    });

    expect(plan.type).toBe("node:22");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "node:22-alpine" });
    expect(serviceAppMount(plan)?.excludes).toEqual(["node_modules"]);
    expect(plan.command).toBe("npm run dev");
    expect(plan.environment).toMatchObject({ NODE_ENV: "development" });
    expect(plan.endpoints).toEqual([
      { kind: "internal", port: 3000, protocol: "http", name: "web", primary: true },
      {
        kind: "published",
        port: 3000,
        protocol: "http",
        name: "web",
        primary: true,
        publication: { hostPort: 3001 },
      },
    ]);
  });

  test("preserves entrypoint and leaves authored dependsOn for planner normalization", async () => {
    const plan = await composeNodePlan(node22ServiceType, {
      type: "node:22",
      entrypoint: ["docker-entrypoint.sh"],
      depends_on: ["database"],
    });

    expect(plan.entrypoint).toEqual(["docker-entrypoint.sh"]);
    expect(plan.dependsOn).toEqual([]);
    expect(plan.listenerAuthority).not.toHaveProperty("keepAlive");
  });

  test.each([
    ["no entrypoint", {}],
    ["an authored empty entrypoint", { entrypoint: [] }],
  ])(
    "runs the idle command directly instead of through a custom image's entrypoint with %s",
    async (_, process) => {
      // Given: a tool image whose ENTRYPOINT (`cypress run`) would consume the idle command as arguments.
      const plan = await composeNodePlan(node22ServiceType, {
        type: "node:22",
        image: "cypress/included:16.6.0",
        ...process,
      });

      // Then
      expect(plan.entrypoint).toEqual([]);
      expect(plan.command).toEqual(["node", ...idleCommand.slice(1)]);
      expect(plan.listenerAuthority).toMatchObject({ owner: "application", keepAlive: true });
    },
  );

  test("rejects unsupported node versions with remediation", async () => {
    await expectRejectsToThrow(
      composeNodePlan(node22ServiceType, { type: "node:18" }),
      /Unsupported Node version "18".*Set type to one of: node:lts, node:22, node:24, node:26/,
    );
  });

  test("plan is a valid providerExec target: long-running command + app workdir", async () => {
    const plan = await composeNodePlan(node22ServiceType, { type: "node:22" });

    expect(plan.command).toEqual(idleCommand);
    expect(plan.name).toBe(ServiceName.make("web"));
    expect(String(plan.workingDirectory)).toBe("/app");
    expect(String(serviceAppMount(plan)?.target)).toBe("/app");
  });
});

describe("node:24 ServiceType", () => {
  test("plans a default Node 24 service", async () => {
    const plan = await composeNodePlan(node24ServiceType, { type: "node:24" });

    expect(plan.type).toBe("node:24");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "node:24" });
    expect(plan.environment).toMatchObject({
      LANDO_SERVICE_TYPE: "node:24",
      PORT: "3000",
    });
  });
});

describe("node:26 ServiceType", () => {
  test("plans a default Node 26 service", async () => {
    const plan = await composeNodePlan(node26ServiceType, { type: "node:26" });

    expect(plan.type).toBe("node:26");
    expect(plan.artifact).toEqual({ kind: "ref", ref: "node:26" });
    expect(plan.environment).toMatchObject({
      LANDO_SERVICE_TYPE: "node:26",
      PORT: "3000",
    });
  });
});
