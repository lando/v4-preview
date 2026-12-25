import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigService, PathsService, RuntimeProviderRegistry } from "@lando/core/services";
import { TestRuntimeProvider } from "@lando/core/testing";
import { makeLandoPaths } from "@lando/paths";
import type { LandoPluginModule, PluginDoctorCheckContribution } from "@lando/sdk/plugins";
import { type GlobalConfig, PluginManifest, ProviderId } from "@lando/sdk/schema";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { type Context, Effect, Layer, Schema } from "effect";

import { doctor } from "../../src/cli/commands/doctor.ts";
import { withCwd } from "../_support/temp-cwd.ts";

const buildConfigService = (): Context.Service.Shape<typeof ConfigService> => {
  const config: GlobalConfig = {
    defaultProviderId: ProviderId.make("lando"),
    telemetry: { enabled: false },
  } as GlobalConfig;
  const load = Effect.succeed(config);
  return ConfigService.of({
    load,
    get: (key) => Effect.map(load, (loadedConfig) => loadedConfig[key]),
  });
};

const buildRegistry = () =>
  makeTestRuntimeProviderRegistry({
    list: Effect.succeed([ProviderId.make(TestRuntimeProvider.id)]),
  });

const doctorModule = (check: PluginDoctorCheckContribution): LandoPluginModule => ({
  name: "@lando/doctor-test",
  manifest: Schema.decodeSync(PluginManifest)({
    name: "@lando/doctor-test",
    version: "1.0.0",
    api: 4,
  }),
  doctorChecks: [check],
});

const doctorLayer = (registry = buildRegistry()) =>
  Layer.mergeAll(
    Layer.succeed(RuntimeProviderRegistry, registry),
    Layer.succeed(ConfigService, ConfigService.of(buildConfigService())),
    Layer.succeed(PathsService, makeLandoPaths({ platform: "linux", env: {} })),
  );

describe("doctor() contributed checks", () => {
  test("supplies app identity and context ports to contributed checks in an app directory", async () => {
    // Given
    const root = await mkdtemp(join(tmpdir(), "doctor-contribution-"));
    try {
      await writeFile(
        join(root, ".lando.yml"),
        "name: contextual\nservices:\n  web:\n    image: nginx:alpine\n",
      );
      const module = doctorModule({
        id: "context",
        run: Effect.fnUntraced(function* (input) {
          const resources = yield* input.resources?.inspect({ kind: "volume", limit: 1 }) ??
            Effect.die("Missing resources port");
          const executable = yield* input.executables?.locate("lando") ??
            Effect.die("Missing executables port");
          return [
            {
              name: "context",
              status: "pass",
              severity: "info",
              context: {
                name: input.app?.name ?? "",
                root: input.app?.root ?? "",
                resources: resources.status,
                executable: executable.candidate.kind,
                running: executable.runningBasename,
              },
              solutions: [],
              preempts: true,
            },
          ];
        }),
      });
      // When
      const result = await withCwd(root, () =>
        Effect.runPromise(
          doctor({ env: { PATH: "" }, execPath: "/missing/lando4" }, [module]).pipe(
            Effect.provide(doctorLayer()),
          ),
        ),
      );
      // Then
      expect(result.checks[0]?.context).toEqual({
        name: "contextual",
        root: await realpath(root),
        resources: "unsupported",
        executable: "missing",
        running: "lando4",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("appends a non-preemptive contributed report to the built-in checks", async () => {
    // Given
    const module = doctorModule({
      id: "test-non-preemptive",
      run: () =>
        Effect.succeed([
          {
            name: "test-non-preemptive",
            status: "pass",
            severity: "info",
            runtimeStatus: "ready",
            runtime: { running: true, version: "1.2.3" },
            context: { source: "fake-plugin" },
            solutions: [],
          },
        ]),
    });

    // When
    const result = await Effect.runPromise(doctor({}, [module]).pipe(Effect.provide(doctorLayer())));

    // Then
    expect(result.checks.find((check) => check.name === "test-non-preemptive")).toMatchObject({
      name: "test-non-preemptive",
      status: "pass",
      severity: "info",
      runtimeStatus: "ready",
      runtime: { running: true, version: "1.2.3" },
      context: { source: "fake-plugin" },
      solutions: [],
    });
  });

  test("returns only preemptive contributed reports before provider construction", async () => {
    // Given
    const module = doctorModule({
      id: "test-preemptive",
      run: () =>
        Effect.succeed([
          {
            name: "test-preemptive",
            status: "warn",
            severity: "warn",
            runtimeStatus: "blocked",
            runtime: { running: false },
            context: { source: "fake-plugin" },
            solutions: [{ kind: "manual", description: "Resolve the fake conflict." }],
            preempts: true,
          },
        ]),
    });
    const registryThatMustNotConstruct = makeTestRuntimeProviderRegistry({
      base: buildRegistry(),
      select: () => Effect.die("registry.select() must not run after a preemptive plugin report"),
    });

    // When
    const result = await Effect.runPromise(
      doctor({}, [module]).pipe(Effect.provide(doctorLayer(registryThatMustNotConstruct))),
    );

    // Then
    expect(result.checks.map((check) => check.name)).toEqual(["test-preemptive"]);
    expect(result.provider?.selection.providerId).toBe("lando");
  });

  test("redacts every plugin-authored string before including the report", async () => {
    // Given
    const secret = "plugin-doctor-secret-9f3a7c2e";
    const module = doctorModule({
      id: "test-redaction",
      run: () =>
        Effect.succeed([
          {
            name: "test-redaction",
            subject: secret,
            status: "warn",
            severity: "warn",
            runtimeStatus: `Authorization: Bearer ${secret}`,
            runtime: { running: false, version: secret },
            context: { [secret]: [secret, "safe"], password: "hunter2" },
            solutions: [
              {
                kind: "manual",
                description: `Replace ${secret}`,
                command: `example --token=${secret}`,
              },
            ],
          },
        ]),
    });

    // When
    const result = await Effect.runPromise(
      doctor({ env: { PLUGIN_API_TOKEN: secret } }, [module]).pipe(Effect.provide(doctorLayer())),
    );

    // Then
    const report = result.checks.find((check) => check.name === "test-redaction");
    expect(report).toBeDefined();
    expect(report?.subject).toBe("[redacted]");
    expect(report?.context["[redacted]"]).toEqual(["[redacted]", "safe"]);
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(JSON.stringify(report)).not.toContain("hunter2");
    expect(JSON.stringify(report)).toContain("[redacted]");
  });

  test("drops an oversized plugin context with an attributed self check", async () => {
    // Given
    const module = doctorModule({
      id: "test-oversized-context",
      run: () =>
        Effect.succeed([
          {
            name: "test-oversized-context",
            status: "warn",
            severity: "warn",
            context: { evidence: "x".repeat(2_001) },
            solutions: [],
          },
        ]),
    });

    // When
    const result = await Effect.runPromise(doctor({}, [module]).pipe(Effect.provide(doctorLayer())));

    // Then
    expect(result.checks.some((check) => check.name === "test-oversized-context")).toBe(false);
    expect(result.checks.some((check) => check.name === "selected-provider")).toBe(true);
    expect(result.checks.filter((check) => check.name === "doctor-self")).toContainEqual(
      expect.objectContaining({
        subject: "plugin-check:test-oversized-context",
        context: expect.objectContaining({
          probe: "plugin-check:test-oversized-context",
          reason: "failure",
          checkId: "test-oversized-context",
          failure: "PluginDoctorReportInvalidError",
        }),
      }),
    );
  });

  test("drops more than 32 reports from one plugin check", async () => {
    // Given
    const module = doctorModule({
      id: "test-excess-reports",
      run: () =>
        Effect.succeed(
          Array.from({ length: 33 }, (_, index) => ({
            name: `test-excess-report-${index}`,
            status: "warn" as const,
            severity: "warn" as const,
            context: {},
            solutions: [],
          })),
        ),
    });

    // When
    const result = await Effect.runPromise(doctor({}, [module]).pipe(Effect.provide(doctorLayer())));

    // Then
    expect(result.checks.some((check) => check.name.startsWith("test-excess-report-"))).toBe(false);
    expect(result.checks.filter((check) => check.name === "doctor-self")).toContainEqual(
      expect.objectContaining({
        context: expect.objectContaining({
          probe: "plugin-check:test-excess-reports",
          reason: "failure",
          checkId: "test-excess-reports",
          failure: "PluginDoctorReportInvalidError",
        }),
      }),
    );
  });

  test("fails closed on an invalid plugin report shape without killing doctor", async () => {
    // Given: JSON mirrors an untyped JavaScript plugin crossing the runtime boundary.
    const module = doctorModule({
      id: "test-invalid-shape",
      run: () =>
        Effect.sync(() =>
          JSON.parse(
            '[{"name":"test-invalid-shape","status":"unknown","severity":"warn","context":{},"solutions":[]}]',
          ),
        ),
    });

    // When
    const result = await Effect.runPromise(doctor({}, [module]).pipe(Effect.provide(doctorLayer())));

    // Then
    expect(result.checks.some((check) => check.name === "test-invalid-shape")).toBe(false);
    expect(result.checks.some((check) => check.name === "selected-provider")).toBe(true);
    expect(result.checks.filter((check) => check.name === "doctor-self")).toContainEqual(
      expect.objectContaining({
        context: expect.objectContaining({
          probe: "plugin-check:test-invalid-shape",
          reason: "failure",
          checkId: "test-invalid-shape",
          failure: "PluginDoctorReportInvalidError",
        }),
      }),
    );
  });

  test("attributes a plugin finding to its contribution id without rewriting plugin context", async () => {
    const module = doctorModule({
      id: "attributed",
      run: () =>
        Effect.succeed([
          {
            name: "plugin-finding",
            subject: "authored-subject",
            status: "warn",
            severity: "warn",
            context: { customKey: "authored", extra: "kept" },
            solutions: [],
          },
        ]),
    });

    const result = await Effect.runPromise(doctor({}, [module]).pipe(Effect.provide(doctorLayer())));

    const finding = result.checks.find((check) => check.name === "plugin-finding");
    expect(finding?.contributor).toBe("attributed");
    expect(finding?.subject).toBe("authored-subject");
    expect(finding?.context).toEqual({ customKey: "authored", extra: "kept" });
  });

  test("rejects a plugin report named doctor-self as a reserved invalid payload", async () => {
    const module = doctorModule({
      id: "reserved",
      run: () =>
        Effect.succeed([
          {
            name: "doctor-self",
            status: "pass",
            severity: "info",
            context: { marker: "plugin-authored" },
            solutions: [],
          },
        ]),
    });

    const result = await Effect.runPromise(doctor({}, [module]).pipe(Effect.provide(doctorLayer())));

    expect(result.checks.some((check) => check.context.marker === "plugin-authored")).toBe(false);
    const self = result.checks.find(
      (check) => check.name === "doctor-self" && check.context.probe === "plugin-check:reserved",
    );
    expect(self).toMatchObject({
      status: "fail",
      severity: "error",
      context: { failure: "PluginDoctorReportInvalidError" },
    });
    expect(self?.context.message).toContain("doctor-self");
  });
});
