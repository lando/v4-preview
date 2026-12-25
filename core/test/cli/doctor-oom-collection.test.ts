import { describe, expect, test } from "bun:test";
import { ConfigService, PathsService, RuntimeProviderRegistry } from "@lando/core/services";
import { TestRuntimeProvider } from "@lando/core/testing";
import { makeLandoPaths } from "@lando/paths";
import { type GlobalConfig, ProviderId } from "@lando/sdk/schema";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { type Context, Effect, Layer } from "effect";
import { doctor } from "../../src/cli/commands/doctor.ts";
import { OOM_CHECK_NAME } from "../../src/cli/commands/doctor-oom.ts";

const diedEvent = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  Type: "container",
  Action: "died",
  Actor: {
    ID: "abc123",
    Attributes: {
      name: "lando-myapp--web",
      image: "docker.io/library/php:8.3",
      containerExitCode: "137",
      "dev.lando.app": "myapp",
      "dev.lando.service": "web",
    },
  },
  ...overrides,
});

const buildRegistry = (provider: typeof TestRuntimeProvider) =>
  makeTestRuntimeProviderRegistry({
    list: Effect.succeed([ProviderId.make(provider.id)]),
    select: () => Effect.succeed(provider),
  });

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

const buildLayers = (provider: typeof TestRuntimeProvider) =>
  Layer.mergeAll(
    Layer.succeed(RuntimeProviderRegistry, buildRegistry(provider)),
    Layer.succeed(ConfigService, ConfigService.of(buildConfigService())),
    Layer.succeed(PathsService, makeLandoPaths({ platform: "linux", env: {} })),
  );

describe("doctor collection of oom died events", () => {
  test("doctor consumes injected died-event payloads and appends redacted oom checks", async () => {
    const provider = { ...TestRuntimeProvider, id: "lando" };
    const result = await Effect.runPromise(
      doctor({
        diedEventPayloads: [
          diedEvent({
            OOMKilled: true,
            Actor: {
              Attributes: {
                name: "lando-x--web",
                image: "oci://user:s3cr3t@r.example.com/a",
                "dev.lando.app": "myapp",
                "dev.lando.service": "web",
              },
            },
          }),
          diedEvent(),
          { Type: "image", Action: "died" },
        ],
      }).pipe(Effect.provide(buildLayers(provider))),
    );

    const oomCheck = result.checks.find((check) => check.name === OOM_CHECK_NAME);
    expect(oomCheck).toBeDefined();
    expect(oomCheck?.context.app).toBe("myapp");
    expect(oomCheck?.context.service).toBe("web");
    expect(oomCheck?.context.oomKilled).toBe("true");
    expect(JSON.stringify(result)).not.toContain("s3cr3t");
  });

  test("a stalled event-history request does not discard provider checks", async () => {
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      getContainerDiedEvents: Effect.never,
    };
    const result = await Effect.runPromise(
      doctor({ env: { LANDO_DOCTOR_SECTION_BUDGET_MS: "1000" } }).pipe(Effect.provide(buildLayers(provider))),
    );

    expect(result.checks.some((check) => check.name === "selected-provider")).toBe(true);
    expect(
      result.checks.some(
        (check) => check.name === "doctor-self" && check.context.probe === "container-died-events",
      ),
    ).toBe(true);
  });
  test("doctor consumes provider died-event payloads when the provider exposes them", async () => {
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      getContainerDiedEvents: Effect.succeed([diedEvent({ OOMKilled: true })]),
    };
    const result = await Effect.runPromise(doctor().pipe(Effect.provide(buildLayers(provider))));

    expect(result.checks.some((check) => check.name === OOM_CHECK_NAME)).toBe(true);
  });
});
