import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileValidationError } from "@lando/core/errors";
import { LandofileShape, type ProviderCapabilities } from "@lando/core/schema";
import { AppPlanner, PathsService } from "@lando/core/services";
import * as AppCacheService from "@lando/engine/cache/service";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { makeLandoPaths } from "@lando/paths";
import { taggedErrorJson } from "@lando/sdk/command-result";
import { describeFailure } from "@lando/sdk/renderer";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect";
import { literalLandofile } from "../_support/value-contracts.ts";

const configCapabilities: ProviderCapabilities = {
  ...TestRuntimeProvider.capabilities,
  composeProjectFields: { supported: ["configs"] },
  composeServiceFields: {
    supported: ["configs", "secrets", "profiles", "labels"],
  },
};

const withAppRoot = async <A>(run: (appRoot: string) => Promise<A>): Promise<A> => {
  const appRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-compose-config-id-")));
  const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-compose-config-id-cache-")));
  const previousCwd = process.cwd();
  const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
  process.chdir(appRoot);
  process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
  try {
    return await run(appRoot);
  } finally {
    process.chdir(previousCwd);
    if (previousCacheRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
    else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
    await rm(appRoot, { recursive: true, force: true });
    await rm(cacheRoot, { recursive: true, force: true });
  }
};

const plannerLayer = AppPlannerLayer.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      AppCacheService.layer,
      BunFileSystem.layer,
      PluginRegistryLayer.layer,
      Layer.succeed(PathsService, makeLandoPaths()),
    ),
  ),
);

const plan = (landofile: typeof LandofileShape.Type) =>
  Effect.runPromise(
    Effect.flatMap(AppPlanner, (planner) =>
      planner.plan(literalLandofile(landofile, process.cwd()), configCapabilities),
    ).pipe(Effect.provide(plannerLayer)),
  );

const planExit = (landofile: typeof LandofileShape.Type) =>
  Effect.runPromiseExit(
    Effect.flatMap(AppPlanner, (planner) =>
      planner.plan(literalLandofile(landofile, process.cwd()), configCapabilities),
    ).pipe(Effect.provide(plannerLayer)),
  );

const expectFailure = <E>(exit: Exit.Exit<unknown, E>): E => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("Expected planning to fail");
  const failure = Cause.findErrorOption(exit.cause);
  expect(Option.isSome(failure)).toBe(true);
  if (!Option.isSome(failure)) throw new Error("Expected a typed planning failure");
  return failure.value;
};

describe("Compose config file identity", () => {
  test("Given a file-backed config, when the file content changes, then planning misses the cached plan", async () => {
    await withAppRoot(async (appRoot) => {
      const configPath = join(appRoot, "app.conf");
      await writeFile(configPath, "memory_limit=128M\n");
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "config-identity",
        runtime: 4,
        configs: { phpini: { file: "./app.conf" } },
        services: {
          web: {
            image: "node:lts",
            home: false,
            configs: ["phpini"],
          },
        },
      });

      const first = await plan(landofile);
      const cached = await plan(landofile);
      expect(cached.metadata.resolvedAt).toEqual(first.metadata.resolvedAt);
      await writeFile(configPath, "memory_limit=512M\n");
      const second = await plan(landofile);

      expect(second.metadata.resolvedAt).not.toEqual(first.metadata.resolvedAt);
    });
  });

  test("Given a missing config file, when planning, then planning fails closed", async () => {
    await withAppRoot(async () => {
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "missing-config",
        runtime: 4,
        configs: { phpini: { file: "./missing.conf" } },
        services: {
          web: {
            image: "node:lts",
            configs: ["phpini"],
          },
        },
      });

      const failure = expectFailure(await planExit(landofile));
      if (!(failure instanceof LandofileValidationError))
        throw new Error("Expected LandofileValidationError");
      expect(failure.message).toMatch(/missing\.conf/);
    });
  });

  test("Given an external config, when planning, then planning fails closed", async () => {
    await withAppRoot(async () => {
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "external-config",
        runtime: 4,
        configs: { phpini: { external: true } },
        services: {
          web: {
            image: "node:lts",
            configs: ["phpini"],
          },
        },
      });

      const failure = expectFailure(await planExit(landofile));
      if (!(failure instanceof LandofileValidationError))
        throw new Error("Expected LandofileValidationError");
      expect(failure.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["configs", "phpini"],
            suggestion: expect.stringContaining("external configs"),
          }),
        ]),
      );
      expect(describeFailure(taggedErrorJson(failure)).issueLines.join("\n")).toContain(
        "external configs are not supported",
      );
    });
  });

  test("Given a grant to an unknown config, when planning, then planning fails closed", async () => {
    await withAppRoot(async () => {
      const landofile = Schema.decodeUnknownSync(LandofileShape)({
        name: "unknown-grant",
        runtime: 4,
        services: {
          web: {
            image: "node:lts",
            configs: ["phpini"],
          },
        },
      });

      const failure = expectFailure(await planExit(landofile));
      if (!(failure instanceof LandofileValidationError))
        throw new Error("Expected LandofileValidationError");
      expect(failure.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["configs", "phpini"],
            message: expect.stringContaining("phpini"),
          }),
        ]),
      );
    });
  });
});
