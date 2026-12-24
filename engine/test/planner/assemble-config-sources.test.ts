import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileValidationError } from "@lando/sdk/errors";
import { type LandofileShape, ServiceName } from "@lando/sdk/schema";
import { AppPlanner } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import * as cache from "../../src/cache/app-plan.ts";
import * as AppCacheService from "../../src/cache/service.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const withTempCwd = async (run: (root: string) => Promise<void>) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-config-plan-")));
  const previous = process.cwd();
  try {
    process.chdir(root);
    await writeFile(join(root, ".lando.yml"), "name: config-test\nruntime: 4\n");
    await writeFile(join(root, "server.conf"), "first\n");
    await mkdir(join(root, "conf"));
    await run(root);
  } finally {
    process.chdir(previous);
    await rm(root, { recursive: true, force: true });
  }
};

const plan = (type: string, configFiles: { readonly server?: string; readonly dir?: string }) => {
  const landofile: LandofileShape = {
    name: "config-test",
    runtime: 4,
    services: { [ServiceName.make("db")]: { type, configFiles } },
  };
  return Effect.flatMap(AppPlanner, (planner) =>
    planTestLandofile(planner, landofile, TestRuntimeProvider.capabilities),
  ).pipe(
    Effect.provide(
      AppPlannerLayer.layer.pipe(Layer.provide(Layer.mergeAll(AppCacheService.layer, pathsServiceLayer()))),
    ),
    Effect.provide(PluginRegistryLayer.layer),
  );
};

test("changes the derived plan cache key when config bytes change", () =>
  withTempCwd(async (root) => {
    // Given
    const keys = spyOn(cache, "deriveAppPlanCacheKey");
    try {
      await Effect.runPromise(plan("postgres", { server: "server.conf" }));
      const original = keys.mock.results.at(-1)?.value;
      expect(typeof original).toBe("string");
      // When
      await writeFile(join(root, "server.conf"), "second\n");
      await Effect.runPromise(plan("postgres", { server: "server.conf" }));
      // Then
      expect(keys.mock.results.at(-1)?.value).not.toBe(original);
    } finally {
      keys.mockRestore();
    }
  }));

test("rejects an escaping config source before provider action", () =>
  withTempCwd(async () => {
    // Given
    const restart = spyOn(TestRuntimeProvider, "restart");
    try {
      // When
      const result = await Effect.runPromise(
        plan("postgres", { server: "../outside.conf" }).pipe(
          Effect.tap((app) => TestRuntimeProvider.restart({ app: app.id, service: ServiceName.make("db") })),
          Effect.result,
        ),
      );
      // Then
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toBeInstanceOf(LandofileValidationError);
        expect(result.failure).toMatchObject({
          issues: [{ path: ["services", "db", "configFiles", "server"] }],
        });
      }
      expect(restart).not.toHaveBeenCalled();
    } finally {
      restart.mockRestore();
    }
  }));

test.each([
  {
    type: "postgres",
    configFiles: { server: "server.conf" },
    source: { key: "server", authored: "server.conf", digest: sha256("first\n") },
  },
  {
    type: "solr",
    configFiles: { dir: "conf" },
    source: { key: "dir", authored: "conf", digest: sha256("") },
  },
])("carries the $type source identity in the finished service extension", ({ type, configFiles, source }) =>
  withTempCwd(async (root) => {
    // When
    const app = await Effect.runPromise(plan(type, configFiles));
    // Then
    expect(app.services[ServiceName.make("db")]?.extensions["@lando/core/service-features"]).toMatchObject({
      configSources: [{ ...source, source: join(root, source.authored) }],
    });
  }),
);

import { planTestLandofile } from "../compiled-landofile.ts";
