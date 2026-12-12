import { describe, expect, test } from "bun:test";
import { linuxMvpCapabilities } from "@lando/provider-lando";
import { sha256Hex } from "@lando/sdk/digest";
import {
  LandofileShape,
  PortablePath,
  type ServiceConfig,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { ServiceTypeProjectFileInput } from "@lando/sdk/services";
import { Effect, Schema } from "effect";

import { node22ServiceType } from "../src/services/node.ts";
import {
  NODE_PACKAGE_CACHE,
  NODE_PACKAGE_CACHE_PRELOAD,
  NODE_PACKAGE_CACHE_PRELOAD_SOURCE,
  NODE_PACKAGE_CACHE_STEP_ID,
  NODE_PACKAGE_CACHE_TARGET,
  withNodePackageCachePreload,
} from "../src/services/node-package-cache.ts";
import { composeServicePlan } from "./support/compose-harness.ts";
import { acquireTempAppRoot } from "./support/live-app-scope.ts";
import { planOwnershipFixture, requireWeb } from "./support/php-ownership-stack.ts";

const metadata = {
  resolvedAt: "2026-11-23T00:00:00Z",
  source: "/srv/apps/node-cache/.lando.yml",
  runtime: 4 as const,
};

const BuildSteps = Schema.Struct({
  buildSteps: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.optionalKey(Schema.String),
        phase: Schema.optionalKey(Schema.String),
        command: Schema.Unknown,
        user: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

const PRELOAD_OPTION = `--require=${NODE_PACKAGE_CACHE_PRELOAD}`;

const present = (path: string, text: string): ServiceTypeProjectFileInput => ({
  path,
  present: true,
  text,
  sha256: sha256Hex(text),
});

// The planner declares project files only for a catalog-owned toolchain.
const CATALOG_FILES = [present("package.json", JSON.stringify({ name: "app" }))];

const decodeService = (raw: unknown): ServiceConfig => {
  const landofile = Schema.decodeUnknownSync(LandofileShape)({ name: "node-cache", services: { web: raw } });
  const service = landofile.services?.[ServiceName.make("web")];
  if (service === undefined) throw new Error("web service missing");
  return service;
};

const composeNodePlan = (
  raw: Record<string, unknown>,
  projectFiles: ReadonlyArray<ServiceTypeProjectFileInput> = CATALOG_FILES,
): Promise<ServicePlan> =>
  composeServicePlan({
    serviceType: node22ServiceType,
    service: decodeService({ type: node22ServiceType.id, ...raw }),
    appRoot: "/srv/apps/node-cache",
    appName: "node-cache",
    serviceName: "web",
    metadata,
    projectFiles,
  });

const cacheStep = (plan: ServicePlan) =>
  (
    Schema.decodeUnknownSync(BuildSteps)(plan.extensions["@lando/core/service-features"]).buildSteps ?? []
  ).find((step) => step.id === NODE_PACKAGE_CACHE_STEP_ID);

const cacheMount = (plan: ServicePlan) =>
  plan.mounts.filter((mount) => mount.target === NODE_PACKAGE_CACHE_TARGET);

describe("shared Node package cache plan", () => {
  test("mounts the shared cache, loads the preload, and installs it in the image", async () => {
    const plan = await composeNodePlan({});

    expect(cacheMount(plan)).toEqual([
      {
        type: "volume",
        origin: "service",
        store: NODE_PACKAGE_CACHE.store,
        target: PortablePath.make(NODE_PACKAGE_CACHE_TARGET),
        readOnly: false,
      },
    ]);
    expect(plan.environment.NODE_OPTIONS).toBe(PRELOAD_OPTION);
    expect(cacheStep(plan)).toMatchObject({ phase: "build", user: "root" });
    // The preload bytes ride in the step argv, so changing them changes the image build key.
    expect(cacheStep(plan)?.command).toContain(NODE_PACKAGE_CACHE_PRELOAD_SOURCE);
    for (const name of ["npm_config_cache", "npm_config_store_dir", "pnpm_config_store_dir"]) {
      expect(plan.environment[name]).toBeUndefined();
    }
  });

  test("puts the preload ahead of an authored NODE_OPTIONS", async () => {
    const plan = await composeNodePlan({ environment: { NODE_OPTIONS: "--max-old-space-size=4096" } });

    expect(plan.environment.NODE_OPTIONS).toBe(`${PRELOAD_OPTION} --max-old-space-size=4096`);
  });

  test.each([
    { label: "packageCache is false", raw: { packageCache: false }, files: CATALOG_FILES },
    { label: "the author owns the image", raw: { image: "my/node:22" }, files: [] },
  ])("configures no shared cache when $label", async ({ raw, files }) => {
    const plan = await composeNodePlan(raw, files);

    expect(cacheMount(plan)).toEqual([]);
    expect(plan.environment.NODE_OPTIONS).toBeUndefined();
    expect(cacheStep(plan)).toBeUndefined();
  });

  test("lets an authored mount at the cache target replace the shared volume", async () => {
    const plan = await composeNodePlan({ mounts: [`/tmp/my-node-cache:${NODE_PACKAGE_CACHE_TARGET}`] });

    expect(cacheMount(plan)).toEqual([
      {
        type: "bind",
        origin: "authored",
        source: "/tmp/my-node-cache",
        target: PortablePath.make(NODE_PACKAGE_CACHE_TARGET),
        readOnly: false,
        realization: "passthrough",
      },
    ]);
    expect(plan.environment.NODE_OPTIONS).toBe(PRELOAD_OPTION);
  });
});

describe("shared Node package cache ownership", () => {
  test("keeps the cache root open to every writer when the service has a project user", async () => {
    const app = await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(acquireTempAppRoot("node-cache-owner-"), (root) =>
          planOwnershipFixture(
            root,
            { id: "node-cache-owner", services: { web: { type: "node:22", user: "1000:1000" } } },
            linuxMvpCapabilities,
          ),
        ),
      ),
    );
    const web = requireWeb(app);
    const steps =
      Schema.decodeUnknownSync(BuildSteps)(web.extensions["@lando/core/service-features"]).buildSteps ?? [];

    expect(web.projectUser).toEqual({ name: "1000", uid: 1000, gid: 1000 });
    expect(cacheStep(web)?.command).toContainEqual(
      expect.stringContaining(`install -d -o 0 -g 0 -m 1777 ${NODE_PACKAGE_CACHE_TARGET}`),
    );
    const prepare = steps.find((step) => step.id === "lando.storage:own-data-trees");
    expect(prepare?.command).toContainEqual(
      expect.stringContaining("chown -R '1000:1000' '/app/node_modules'"),
    );
    expect(prepare?.command).not.toContainEqual(expect.stringContaining(NODE_PACKAGE_CACHE_TARGET));
  });
});

describe("withNodePackageCachePreload", () => {
  test("keeps every authored NODE_OPTIONS form after the preload", () => {
    const prefix = `${PRELOAD_OPTION} `;
    expect(withNodePackageCachePreload(undefined)).toBe(PRELOAD_OPTION);
    expect(withNodePackageCachePreload("")).toBe(PRELOAD_OPTION);
    expect(withNodePackageCachePreload({ _tag: "SecretRef", reference: "node-options" })).toEqual({
      _tag: "BoundText",
      parts: [prefix, { reference: "node-options", encoding: "raw" }],
    });
    expect(
      withNodePackageCachePreload({
        _tag: "BoundText",
        parts: ["--inspect ", { reference: "token", encoding: "uri-component" }],
      }),
    ).toEqual({
      _tag: "BoundText",
      parts: [prefix, "--inspect ", { reference: "token", encoding: "uri-component" }],
    });
    expect(
      withNodePackageCachePreload({ _tag: "RouteText", parts: [{ service: "web", encoding: "raw" }] }),
    ).toEqual({ _tag: "RouteText", parts: [prefix, { service: "web", encoding: "raw" }] });
  });
});
