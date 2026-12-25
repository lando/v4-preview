import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { DataTreeOwnershipCapabilityError } from "@lando/sdk/errors";
import { LandofileShape, ServiceName } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Cause, Effect, Exit, Layer, Option, Schema } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";

const capabilities = { ...TestRuntimeProvider.capabilities, artifactBuild: true };

const planEffect = (appRoot: string, landofile: LandofileShape) => {
  const planner = AppPlannerLayer.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        PluginRegistryLayer.layer,
        BunFileSystem.layer,
        Layer.succeed(
          PathsService,
          makeLandoPaths({
            platform: "linux",
            home: appRoot,
            env: {},
            userCacheRoot: join(appRoot, "cache"),
          }),
        ),
      ),
    ),
  );
  return planWithCapabilities(literalTestLandofile(landofile, appRoot), capabilities).pipe(
    Effect.provide(planner),
  );
};

const withAppRoot = async <T>(run: (appRoot: string) => Promise<T>): Promise<T> => {
  const root = await mkdtemp(join(tmpdir(), "lando-planner-data-tree-"));
  const appRoot = join(root, "app");
  await mkdir(appRoot, { recursive: true });
  try {
    return await run(appRoot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const plan = (appRoot: string, landofile: LandofileShape) =>
  Effect.runPromise(planEffect(appRoot, landofile));

const planFailure = async (appRoot: string, landofile: LandofileShape) => {
  const exit = await Effect.runPromiseExit(planEffect(appRoot, landofile));
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("Expected failure");
  return Option.getOrThrow(Cause.findErrorOption(exit.cause));
};

const landofile = (services: Record<string, unknown>): LandofileShape =>
  Schema.decodeUnknownSync(LandofileShape)({ name: "data-tree-app", runtime: 4, services });

const mountInitialization = (appPlan: Awaited<ReturnType<typeof plan>>, service: string, target: string) => {
  const planned = appPlan.services[ServiceName.make(service)];
  const mount = planned?.mounts.find((entry) => entry.type === "volume" && entry.target === target);
  return mount?.type === "volume" ? mount.initialization : undefined;
};

describe("Planned-user ownership of volume-backed data trees", () => {
  test("Given solr with cores under a numeric user, When planned, Then the data tree is prepared for that user", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(
        appRoot,
        landofile({
          search: { type: "solr", cores: ["default"], user: "10001:10001", home: false },
        }),
      );
      expect(mountInitialization(appPlan, "search", "/var/solr")).toEqual({
        owner: "user",
        user: "10001:10001",
        mode: 0o770,
      });
    });
  });

  test("Given minio under a numeric user, When planned, Then the bucket tree is prepared for that user", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(
        appRoot,
        landofile({
          store: { type: "minio", image: "example.test/minio:fixture", user: "10001", home: false },
        }),
      );
      expect(mountInitialization(appPlan, "store", "/data")).toEqual({
        owner: "user",
        user: "10001",
        mode: 0o770,
      });
    });
  });

  test("Given solr with no authored user, When planned, Then no ownership initialization is added", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(
        appRoot,
        landofile({ search: { type: "solr", cores: ["default"], home: false } }),
      );
      expect(mountInitialization(appPlan, "search", "/var/solr")).toBeUndefined();
    });
  });

  test("Given solr running as the identity the image seeds, When planned, Then no ownership initialization is added", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(appRoot, landofile({ search: { type: "solr", user: "solr", home: false } }));
      expect(mountInitialization(appPlan, "search", "/var/solr")).toBeUndefined();
    });
  });

  test("Given minio running as root, When planned, Then no ownership initialization is added", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(
        appRoot,
        landofile({ store: { type: "minio", image: "example.test/minio:fixture", user: "root" } }),
      );
      expect(mountInitialization(appPlan, "store", "/data")).toBeUndefined();
    });
  });

  test("Given solr running as a user the type does not declare, When planned, Then it refuses before provider action", async () => {
    await withAppRoot(async (appRoot) => {
      const failure = await planFailure(
        appRoot,
        landofile({ search: { type: "solr", cores: ["default"], user: "www-data", home: false } }),
      );
      expect(failure).toBeInstanceOf(DataTreeOwnershipCapabilityError);
      expect(failure).toMatchObject({
        _tag: "DataTreeOwnershipCapabilityError",
        service: "search",
        serviceType: "solr",
        target: "/var/solr",
        path: ["services", "search", "user"],
        user: "www-data",
      });
    });
  });

  test("Given minio running as a user the type does not declare, When planned, Then it refuses before provider action", async () => {
    await withAppRoot(async (appRoot) => {
      const failure = await planFailure(
        appRoot,
        landofile({
          store: { type: "minio", image: "example.test/minio:fixture", user: "minio-user", home: false },
        }),
      );
      expect(failure).toBeInstanceOf(DataTreeOwnershipCapabilityError);
      expect(failure).toMatchObject({
        _tag: "DataTreeOwnershipCapabilityError",
        service: "store",
        target: "/data",
        path: ["services", "store", "image"],
      });
    });
  });

  test.each([undefined, { path: "/tmp/h" }])(
    "Given a Landofile-supplied image and home %j, When planned, Then data-tree ownership still refuses the named user",
    async (home) => {
      await withAppRoot(async (appRoot) => {
        const failure = await planFailure(
          appRoot,
          landofile({
            search: {
              type: "solr",
              image: "example/custom-solr:1",
              user: "solr",
              ...(home === undefined ? {} : { home }),
            },
          }),
        );
        expect(failure).toBeInstanceOf(DataTreeOwnershipCapabilityError);
        expect(failure).toMatchObject({ path: ["services", "search", "image"] });
      });
    },
  );

  test("Given two services sharing a global each-writer cache, When planned, Then every consumer stamps each-writer initialization", async () => {
    await withAppRoot(async (appRoot) => {
      const appPlan = await plan(
        appRoot,
        landofile({
          web: { type: "node:22" },
          tools: {
            type: "compose",
            image: "docker.io/library/node:22",
            storage: [
              {
                store: "lando-cache-node-packages",
                target: "/var/lib/lando/node-cache",
                scope: "global",
                kind: "cache",
                key: "node-packages",
              },
            ],
          },
        }),
      );
      expect(mountInitialization(appPlan, "web", "/var/lib/lando/node-cache")).toEqual({
        owner: "each-writer",
      });
      expect(mountInitialization(appPlan, "tools", "/var/lib/lando/node-cache")).toEqual({
        owner: "each-writer",
      });
    });
  });
});
