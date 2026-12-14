import { describe, expect, test } from "bun:test";
import { LandofileShape, type ServiceConfig, ServiceName } from "@lando/sdk/schema";
import { MINIO_DEFAULT_PASSWORD } from "@lando/sdk/secrets";
import { Effect, Schema } from "effect";

import { MINIO_FEATURE_ID, minioServiceFeature, minioServiceType } from "../src/services/minio.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const metadata = {
  resolvedAt: "2026-08-18T00:00:00Z",
  source: "/srv/apps/myapp/.lando.yml",
  runtime: 4 as const,
};

const featureOverrides = new Map([[MINIO_FEATURE_ID, minioServiceFeature]]);
const FIXTURE_IMAGE = "example.test/minio:fixture";

const minioService = (serviceDefinition: Record<string, unknown>): ServiceConfig => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "myapp",
    services: { storage: { image: FIXTURE_IMAGE, ...serviceDefinition } },
  });
  const service = landofile.services?.[ServiceName.make("storage")];
  if (service === undefined) throw new Error("storage service missing");
  return service;
};

const planMinioService = (
  serviceDefinition: Record<string, unknown>,
  names: { appName: string; dataName?: string } = { appName: "myapp" },
) =>
  composeServicePlan({
    serviceType: minioServiceType,
    service: minioService(serviceDefinition),
    appRoot: "/srv/apps/myapp",
    ...names,
    serviceName: "storage",
    metadata,
    featureOverrides,
  });

describe("minio ServiceType", () => {
  test.each([
    { endpoints: undefined, declare: true },
    { endpoints: [], declare: true },
    { endpoints: [], declare: false },
  ])(
    "rejects an effective feature console port colliding with the API: %j",
    async ({ endpoints, declare }) => {
      // Given a valid parent resolution overridden to a colliding effective console port.
      const serviceType = {
        ...minioServiceType,
        resolve: (input: Parameters<typeof minioServiceType.resolve>[0]) =>
          minioServiceType.resolve(input).pipe(
            Effect.map((resolution) => ({
              ...resolution,
              features: [{ id: MINIO_FEATURE_ID, config: { consolePort: 9000 } }],
            })),
          ),
      };
      const { declareEndpoints: _declareEndpoints, ...applicationOnly } = minioServiceFeature;
      // When / Then declaration and application each reject through the tagged feature boundary.
      await expect(
        composeServicePlan({
          serviceType,
          service: minioService({
            type: "minio",
            consolePort: 19001,
            ...(endpoints === undefined ? {} : { endpoints }),
          }),
          appRoot: "/srv/apps/myapp",
          appName: "myapp",
          serviceName: "storage",
          metadata,
          featureOverrides: new Map([[MINIO_FEATURE_ID, declare ? minioServiceFeature : applicationOnly]]),
        }),
      ).rejects.toMatchObject({
        _tag: "ServiceFeatureError",
        feature: MINIO_FEATURE_ID,
        cause: { path: ["port"], suggestion: expect.any(String) },
        remediation: expect.any(String),
      });
    },
  );

  test("command and console endpoint consume feature config instead of normalized consolePort", async () => {
    // Given intentionally different feature and normalized console ports.
    const serviceType = {
      ...minioServiceType,
      resolve: (input: Parameters<typeof minioServiceType.resolve>[0]) =>
        minioServiceType.resolve(input).pipe(
          Effect.map((resolution) => ({
            ...resolution,
            features: [{ id: MINIO_FEATURE_ID, config: { consolePort: 19002 } }],
          })),
        ),
    };
    // When the real feature composition runs.
    const plan = await composeServicePlan({
      serviceType,
      service: minioService({ type: "minio", consolePort: 19001 }),
      appRoot: "/srv/apps/myapp",
      appName: "myapp",
      serviceName: "storage",
      metadata,
      featureOverrides,
    });
    // Then both executable outputs follow the feature declaration.
    expect(plan.command).toEqual([
      'mkdir -p /data/$MINIO_BUCKET && exec minio server /data --address :9000 --console-address :19002 "$@"',
      "minio",
    ]);
    expect(plan.endpoints).toContainEqual({
      kind: "internal",
      port: 19002,
      protocol: "http",
      name: "console",
      scan: { path: "/" },
    });
  });

  test("selects independent console and API ports, reclaiming 9001 for the API", async () => {
    // Given / When
    const plan = await planMinioService({ type: "minio", port: 9001, consolePort: 19001 });
    // Then
    expect(plan.command).toEqual([
      'mkdir -p /data/$MINIO_BUCKET && exec minio server /data --address :9001 --console-address :19001 "$@"',
      "minio",
    ]);
    expect(plan.endpoints).toEqual([
      {
        kind: "internal",
        port: 9001,
        protocol: "http",
        name: "storage",
        primary: true,
        scan: { path: "/minio/health/live" },
      },
      { kind: "internal", port: 19001, protocol: "http", name: "console", scan: { path: "/" } },
    ]);
    expect(plan.environment?.MC_HOST_local).toEndWith("@127.0.0.1:9001");
  });

  test("supplies selected default arguments to an authored entrypoint", async () => {
    // Given / When
    const plan = await planMinioService({ type: "minio", consolePort: 19001, entrypoint: ["minio"] });
    // Then
    expect(plan.entrypoint).toEqual(["minio"]);
    expect(plan.command).toEqual(["server", "/data", "--address", ":9000", "--console-address", ":19001"]);
  });

  test.each([
    { command: ["custom", "--literal", "a b"], entrypoint: ["/custom", "--flag"] },
    { command: "custom --literal 'a b'", entrypoint: "/custom --flag" },
  ])("preserves authored launchers with selected consolePort: %j", async ({ command, entrypoint }) => {
    // Given / When
    const plan = await planMinioService({ type: "minio", consolePort: 19001, command, entrypoint });
    // Then
    expect(plan.command).toEqual(command);
    expect(plan.entrypoint).toEqual(entrypoint);
  });

  test.each([{ port: 9001 }, { consolePort: 9000 }, { port: 19001, consolePort: 19001 }])(
    "rejects colliding effective listeners: %j",
    async (ports) => {
      // Given / When / Then
      await expect(planMinioService({ type: "minio", ...ports })).rejects.toMatchObject({
        _tag: "ServiceFeatureError",
        feature: MINIO_FEATURE_ID,
        cause: { path: ["port"], suggestion: expect.any(String) },
        remediation: expect.any(String),
      });
    },
  );

  test("plans the supplied MinIO artifact, command, endpoints, and persistent storage", async () => {
    const plan = await planMinioService({ type: "minio" });

    expect(plan.type).toBe("minio");
    expect(plan.artifact).toEqual({ kind: "ref", ref: FIXTURE_IMAGE });
    expect(plan.entrypoint).toEqual(["/bin/sh", "-c"]);
    expect(plan.command).toEqual([
      'mkdir -p /data/$MINIO_BUCKET && exec minio server /data --address :9000 --console-address :9001 "$@"',
      "minio",
    ]);
    expect(plan.endpoints).toEqual([
      {
        kind: "internal",
        port: 9000,
        protocol: "http",
        name: "storage",
        primary: true,
        scan: { path: "/minio/health/live" },
      },
      { kind: "internal", port: 9001, protocol: "http", name: "console", scan: { path: "/" } },
    ]);
    const volumes = plan.mounts.filter((mount) => mount.type === "volume");
    expect(volumes).toHaveLength(1);
    expect(volumes[0]?.store).toBe("lando-myapp--storage--minio-data");
    expect(String(volumes[0]?.target)).toBe("/data");
    expect(volumes[0]?.readOnly).toBe(false);
  });

  test("sets root credentials, bucket name, and mc alias for a compatible image", async () => {
    const plan = await planMinioService({ type: "minio" });

    expect(MINIO_DEFAULT_PASSWORD.length).toBeGreaterThanOrEqual(8);
    expect(plan.environment).toMatchObject({
      MINIO_ROOT_USER: "lando",
      MINIO_ROOT_PASSWORD: MINIO_DEFAULT_PASSWORD,
      MINIO_BUCKET: "myapp",
      MC_HOST_local: `http://lando:${MINIO_DEFAULT_PASSWORD}@127.0.0.1:9000`,
    });
    expect(plan.environment?.MINIO_DEFAULT_BUCKETS).toBeUndefined();
  });

  test("uses the authored bucket and preserves authored credentials", async () => {
    const plan = await planMinioService({
      type: "minio",
      bucket: "assets",
      environment: {
        MINIO_ROOT_USER: "author",
        MINIO_ROOT_PASSWORD: "secret",
      },
    });

    expect(plan.environment).toMatchObject({
      MINIO_ROOT_USER: "author",
      MINIO_ROOT_PASSWORD: "secret",
      MINIO_BUCKET: "assets",
      MC_HOST_local: "http://author:secret@127.0.0.1:9000",
    });
  });

  test("binds the authored API port on the server, endpoint, alias, and healthcheck", async () => {
    const plan = await planMinioService({ type: "minio", port: 19000 });

    expect(plan.command).toEqual([
      'mkdir -p /data/$MINIO_BUCKET && exec minio server /data --address :19000 --console-address :9001 "$@"',
      "minio",
    ]);
    expect(plan.endpoints).toEqual([
      {
        kind: "internal",
        port: 19000,
        protocol: "http",
        name: "storage",
        primary: true,
        scan: { path: "/minio/health/live" },
      },
      { kind: "internal", port: 9001, protocol: "http", name: "console", scan: { path: "/" } },
    ]);
    expect(plan.environment?.MC_HOST_local).toBe(`http://lando:${MINIO_DEFAULT_PASSWORD}@127.0.0.1:19000`);
    expect(plan.healthcheck).toEqual({
      kind: "command",
      command: ["mc", "ready", "local"],
      intervalSeconds: 10,
      timeoutSeconds: 5,
      retries: 5,
      startPeriodSeconds: 30,
    });
  });

  test("preserves authored process fields and replaces the default command", async () => {
    const plan = await planMinioService({
      type: "minio",
      command: ["server", "/data", "--address", ":19000"],
      entrypoint: ["/bin/sh", "-c"],
      working_dir: "/data",
      user: "1000:1000",
    });

    expect(plan.command).toEqual(["server", "/data", "--address", ":19000"]);
    expect(plan.entrypoint).toEqual(["/bin/sh", "-c"]);
    expect(String(plan.workingDirectory)).toBe("/data");
    expect(plan.user).toBe("1000:1000");
  });

  test.each([
    "my uploads",
    "ab",
    "-uploads",
    "uploads-",
    "uploads.",
    "a..b",
    "a.-b",
    "a-.b",
    "Uploads",
    "team_uploads",
    "192.168.1.1",
    "999.0.0.1",
    "minio",
    "team/uploads",
    "u".repeat(64),
  ])("rejects the authored bucket %j, which MinIO would not accept", async (bucket) => {
    await expect(planMinioService({ type: "minio", bucket })).rejects.toMatchObject({
      _tag: "ServiceFeatureError",
      feature: MINIO_FEATURE_ID,
      message: expect.stringContaining("The name cannot be minio or consist of four numeric parts."),
      cause: { path: ["bucket"], suggestion: expect.any(String) },
      remediation: expect.any(String),
    });
  });

  test.each(["assets.example.com", "team-uploads", "a.b", "1.2.3", "1.2.3.a", "abc", "u".repeat(63)])(
    "uses the authored bucket %j verbatim",
    async (bucket) => {
      const plan = await planMinioService({ type: "minio", bucket });

      expect(plan.environment?.MINIO_BUCKET).toBe(bucket);
    },
  );

  test.each([
    ["team  photos", "team--photos"],
    ["team++photos", "team--photos"],
    ["aKb", "a-b"],
    ["My App", "my-app"],
    ["Team_Uploads", "team-uploads"],
    ["assets.example.com", "assets.example.com"],
    ["a..b", "a.b"],
    ["10.0.0.1", "10-0-0-1"],
    ["minio", "minio-bucket"],
    ["a.-b", "a--b"],
    [`${"a".repeat(62)}-x`, "a".repeat(62)],
    ["a", "a-bucket"],
    ["_app_", "app"],
    ["u".repeat(64), "u".repeat(63)],
    ["...", "app"],
  ])("keeps the bucket derived from %j across an app rename", async (dataName, bucket) => {
    const original = await planMinioService({ type: "minio" }, { appName: dataName });
    const renamed = await planMinioService({ type: "minio" }, { appName: "renamed", dataName });

    expect(original.environment?.MINIO_BUCKET).toBe(bucket);
    expect(renamed.environment?.MINIO_BUCKET).toBe(bucket);
  });
});
