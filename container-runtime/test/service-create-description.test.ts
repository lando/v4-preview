import { describe, expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  type ServicePlan,
  ServicePlan as ServicePlanSchema,
} from "@lando/sdk/schema";
import { DateTime, Schema } from "effect";
import { COMMAND_SUPERVISION_EXTENSION_KEY } from "../src/command-supervision.ts";
import { CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE } from "../src/container-helper.ts";
import { dockerLifecycleDialect, libpodLifecycleDialect } from "../src/dialect.ts";
import { describeServiceCreate } from "../src/service-create-description.ts";

const providerId = ProviderId.make("lando");

const service = (overrides: Readonly<Record<string, unknown>> = {}): ServicePlan =>
  Schema.decodeUnknownSync(ServicePlanSchema)({
    name: "web",
    type: "node",
    provider: providerId,
    artifact: { kind: "ref", ref: "node:22" },
    environment: {},
    mounts: [],
    endpoints: [],
    routes: [],
    dependsOn: [],
    hostAliases: [],
    metadata: { runtime: 4, resolvedAt: "2026-01-01T00:00:00Z", source: "test" },
    extensions: {},
    ...overrides,
  });

const planWith = (web: ServicePlan): AppPlan => ({
  id: AppId.make("create-view"),
  valueModel: 1,
  name: "Create View",
  slug: "create-view",
  root: AbsolutePath.make("/tmp/lando-create-view"),
  provider: providerId,
  services: { [web.name]: web },
  routes: [],
  stores: [],
  fileSync: [],
  metadata: { resolvedAt: DateTime.makeUnsafe(0), source: "test", runtime: 4 },
  extensions: {},
});

const describeWeb = (web: ServicePlan, dialect: "libpod" | "docker" = "libpod") =>
  describeServiceCreate(
    planWith(web),
    web,
    dialect === "docker" ? dockerLifecycleDialect : libpodLifecycleDialect,
  );

describe("describeServiceCreate", () => {
  test("a supervised service shows the wrapper, its stop contract, and engine healthcheck units", () => {
    // Given a supervised service with a stop signal, a 1001 ms probe, an expanded IPv6 publication, and mixed env
    const web = service({
      command: ["node", "server.js", "--token=literal-in-argv"],
      healthcheck: {
        kind: "command",
        command: ["true"],
        intervalSeconds: 1.001,
        timeoutSeconds: 2,
        retries: 3,
      },
      endpoints: [
        {
          kind: "published",
          port: 3000,
          protocol: "http",
          publication: { bindAddress: "0:0:0:0:0:0:0:1" },
        },
      ],
      environment: {
        PLAIN: "visible-literal-value",
        API_TOKEN: { _tag: "SecretRef", reference: "CC_TOKEN" },
      },
      extensions: {
        [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run",
        compose: { stop_signal: "SIGUSR1", stop_grace_period: "3s", labels: { team: "frontend-squad" } },
      },
    });

    // When the provider describes its create request
    const described = describeWeb(web);

    // Then the supervisor wraps the image entrypoint and owns the stop contract
    expect(described).toMatchObject({
      status: "described",
      engineApi: "libpod",
      image: { kind: "ref", ref: "node:22" },
      entrypointSource: "supervised",
      entrypoint: [
        CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE,
        "service-run",
        "--stop-signal",
        "10",
        "--stop-timeout",
        "3",
        "--",
      ],
      supervision: { helper: "lando-service-run", wraps: "image" },
      commandSource: "plan",
      command: ["node", "server.js", "--token=literal-in-argv"],
      userSource: "image",
      stop: { signal: "SIGUSR1", gracePeriodSeconds: 3, enforcedBy: "lando-service-run" },
      healthcheck: {
        source: "plan",
        kind: "command",
        interval: { seconds: 1.001, nanoseconds: 1_001_000_000 },
        timeout: { seconds: 2, nanoseconds: 2_000_000_000 },
        retries: 3,
      },
      ports: [{ containerPort: 3000, protocol: "tcp", bindAddress: "::1", hostPort: "assigned-at-start" }],
      environment: [
        { name: "PLAIN", kind: "literal" },
        { name: "API_TOKEN", kind: "secret" },
      ],
      labels: { user: ["team"] },
    });
    expect(described.status === "described" ? described.completedAtStart : []).toEqual([
      "image-entrypoint",
      "environment-values",
      "helper-bind",
      "assigned-host-ports",
    ]);
    // And no environment value or label value reaches the description
    const text = JSON.stringify(described);
    expect(text).not.toContain("visible-literal-value");
    expect(text).not.toContain("CC_TOKEN");
    expect(text).not.toContain("frontend-squad");
  });

  test("a supervised planned entrypoint stays after the separator", () => {
    const web = service({
      entrypoint: ["/docker-entrypoint.sh"],
      extensions: { [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run" },
    });

    expect(describeWeb(web)).toMatchObject({
      entrypointSource: "supervised",
      entrypoint: [
        CONTAINER_HELPER_SERVICE_RUN_EXECUTABLE,
        "service-run",
        "--stop-signal",
        "15",
        "--stop-timeout",
        "10",
        "--",
        "/docker-entrypoint.sh",
      ],
      supervision: { wraps: "plan" },
      commandSource: "image",
    });
  });

  test("an unsupervised service leaves the entrypoint to the image and the stop to the engine", () => {
    const web = service({
      user: "node",
      workingDirectory: "/app",
      healthcheck: { kind: "none", intervalSeconds: 1, timeoutSeconds: 1, retries: 1 },
      extensions: { compose: { stop_grace_period: "1m" } },
    });

    expect(describeWeb(web)).toMatchObject({
      entrypointSource: "image",
      commandSource: "image",
      userSource: "plan",
      user: "node",
      workingDir: "/app",
      healthcheck: { source: "disabled" },
      stop: { gracePeriodSeconds: 60, enforcedBy: "engine" },
      completedAtStart: [],
    });
  });

  test("device requests follow the provider's engine dialect", () => {
    const web = service({ extensions: { compose: { gpus: "all" } } });

    expect(describeWeb(web, "docker")).toMatchObject({
      engineApi: "docker",
      deviceRequests: [{ count: -1, capabilities: ["gpu"] }],
    });
    expect(describeWeb(web, "libpod")).not.toHaveProperty("deviceRequests");
  });

  test("a value the create request cannot hold reports the field and the fix", () => {
    const web = service({
      extensions: {
        [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run",
        compose: { stop_signal: "SIGNOPE" },
      },
    });

    expect(describeWeb(web)).toMatchObject({
      status: "invalid",
      field: "stop_signal",
      remediation: expect.stringContaining("SIGTERM"),
    });
  });
});
