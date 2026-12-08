import { expect, test } from "bun:test";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeLandoPaths } from "@lando/paths";
import { LandofileValidationError } from "@lando/sdk/errors";
import { LandofileShape } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { compileTestLandofile } from "./support/compiled-landofile.ts";

const planEither = (landofile: typeof LandofileShape.Type) =>
  Effect.runPromise(
    planWithCapabilities(compileTestLandofile(landofile), TestRuntimeProvider.capabilities).pipe(
      Effect.result,
      Effect.provide(
        AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths()))),
      ),
      Effect.provide(PluginRegistryLayer.layer),
    ),
  );

test("creates no generated stores when Redis persistence is disabled", async () => {
  // Given
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "ephemeral",
    services: { cache: { type: "redis", persist: false } },
  });
  // When
  const plan = await Effect.runPromise(
    planWithCapabilities(compileTestLandofile(landofile), TestRuntimeProvider.capabilities).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(Layer.provide(Layer.succeed(PathsService, makeLandoPaths()))),
      ),
      Effect.provide(PluginRegistryLayer.layer),
    ),
  );
  // Then
  expect(plan.stores).toEqual([]);
  expect(
    Object.values(plan.services).flatMap((service) =>
      service.mounts.filter((mount) => mount.type === "volume"),
    ),
  ).toEqual([]);
});

test("refuses an authored Redis command that bypasses explicit authentication", async () => {
  // Given
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "command-auth",
    services: { cache: { type: "redis", creds: { password: "redis-secret" }, command: ["redis-server"] } },
  });

  // When
  const result = await planEither(landofile);

  // Then
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") {
    expect(result.failure).toBeInstanceOf(LandofileValidationError);
    expect(result.failure.message).toContain("creds.password");
  }
});

test("refuses an authored Redis entrypoint that bypasses explicit persistence", async () => {
  // Given
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "entrypoint-persist",
    services: { cache: { type: "redis", persist: false, entrypoint: ["redis-server"] } },
  });

  // When
  const result = await planEither(landofile);

  // Then
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") {
    expect(result.failure).toBeInstanceOf(LandofileValidationError);
    expect(result.failure.message).toMatch(/authored entrypoint.*persist/);
  }
});

test("preserves an authored Redis command when no managed startup options are present", async () => {
  // Given
  const command = ["redis-server", "--port", "6380"];
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "command-only",
    services: { cache: { type: "redis", command } },
  });

  // When
  const result = await planEither(landofile);

  // Then
  expect(result._tag).toBe("Success");
  if (result._tag === "Success")
    expect(Object.values(result.success.services).map((service) => service.command)).toContainEqual(command);
});

test.each([
  ["user", { user: "someone" }],
  ["database", { database: "app" }],
  ["rootPassword", { rootPassword: "root-secret" }],
] as const)("rejects the unused Redis creds.%s member", async (member, creds) => {
  // Given
  const landofile = Schema.decodeUnknownSync(LandofileShape)({
    name: "redis-creds",
    services: { cache: { type: "redis", creds } },
  });

  // When
  const result = await planEither(landofile);

  // Then
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  if (!(result.failure instanceof LandofileValidationError)) {
    throw new Error("Expected LandofileValidationError");
  }
  expect(result.failure.issues.map((issue) => issue.path)).toContainEqual([
    "services",
    "cache",
    "creds",
    member,
  ]);
});
