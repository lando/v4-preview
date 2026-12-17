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

const buildStepsFor = (plan: ServicePlan) =>
  Schema.decodeUnknownSync(BuildSteps)(plan.extensions["@lando/core/service-features"]).buildSteps ?? [];

const cacheMount = (plan: ServicePlan) =>
  plan.mounts.filter((mount) => mount.target === NODE_PACKAGE_CACHE_TARGET);

const preloadMount = (plan: ServicePlan) =>
  plan.mounts.filter((mount) => mount.target === NODE_PACKAGE_CACHE_PRELOAD);

describe("shared Node package cache plan", () => {
  test("mounts the shared cache and delivers the preload as a read-only inline mount without building an image", async () => {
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
    expect(preloadMount(plan)).toEqual([
      {
        type: "inline",
        origin: "service",
        target: PortablePath.make(NODE_PACKAGE_CACHE_PRELOAD),
        content: NODE_PACKAGE_CACHE_PRELOAD_SOURCE,
        mode: 0o444,
        readOnly: true,
      },
    ]);
    expect(plan.environment.NODE_OPTIONS).toBe(PRELOAD_OPTION);
    expect(buildStepsFor(plan)).toEqual([]);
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
    expect(preloadMount(plan)).toEqual([]);
    expect(plan.environment.NODE_OPTIONS).toBeUndefined();
    expect(buildStepsFor(plan)).toEqual([]);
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
    expect(preloadMount(plan)).toHaveLength(1);
    expect(plan.environment.NODE_OPTIONS).toBe(PRELOAD_OPTION);
  });

  test("skips the inline preload and NODE_OPTIONS when an authored mount covers the preload path", async () => {
    const plan = await composeNodePlan({ mounts: ["/tmp/custom-lib:/usr/local/lib/lando"] });

    expect(preloadMount(plan)).toEqual([]);
    expect(plan.environment.NODE_OPTIONS).toBeUndefined();
  });
});

describe("shared Node package cache ownership", () => {
  test("stamps each-writer root initialization on the cache volume and planned-user on node_modules without a build step", async () => {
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
    const steps = buildStepsFor(web);

    expect(web.projectUser).toEqual({ name: "1000", uid: 1000, gid: 1000 });
    expect(web.artifact).toEqual({ kind: "ref", ref: "node:22" });
    expect(steps).toEqual([]);
    expect(cacheMount(web)).toEqual([
      {
        type: "volume",
        origin: "service",
        store: NODE_PACKAGE_CACHE.store,
        target: PortablePath.make(NODE_PACKAGE_CACHE_TARGET),
        readOnly: false,
        initialization: { owner: "each-writer" },
      },
    ]);
    expect(
      web.mounts.find((mount) => mount.type === "volume" && mount.target === "/app/node_modules"),
    ).toMatchObject({
      type: "volume",
      target: "/app/node_modules",
      initialization: { owner: "user", user: "1000:1000", mode: 0o770 },
    });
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
