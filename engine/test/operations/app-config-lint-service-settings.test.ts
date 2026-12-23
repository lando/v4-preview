import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { definePlugin } from "@lando/sdk/plugins";
import { PluginManifest } from "@lando/sdk/schema";
import { PluginRegistry, type ServiceFeatureDefinition, type ServiceType } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { emitYamlDocument } from "@lando/sdk/yaml";
import { Effect, Layer, Schema } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

const advised: ServiceType = {
  id: "advised",
  name: "advised",
  base: "l337",
  schema: Schema.Unknown,
  resolve: ({ service }) =>
    Effect.succeed({
      base: "l337",
      normalizedConfig: service,
      features: [{ id: "advised.feature" }],
    }),
};

const feature: ServiceFeatureDefinition = {
  id: "advised.feature",
  priority: 100,
  validateEffective: ({ normalizedConfig }) =>
    Effect.succeed({
      handledServiceFields: ["ini"],
      warnings:
        normalizedConfig.ini === undefined
          ? []
          : [
              {
                reason: "acme.low",
                path: ["ini", "limit.size"],
                message: "Too low.",
                suggestion: "Raise it.",
              },
              { path: ["ini"], message: "Unusual settings.", suggestion: "Check them." },
            ],
    }),
  apply: (ctx) => Effect.sync(() => ctx.setArtifact({ kind: "ref", ref: "nginx:1.30-alpine" })),
};

const plugin = definePlugin({
  name: "@test/advised",
  manifest: Schema.decodeUnknownSync(PluginManifest)({
    name: "@test/advised",
    version: "1.0.0",
    api: 4,
    contributes: { serviceTypes: [advised.id], serviceFeatures: [feature.id] },
  }),
  serviceTypes: new Map([[advised.id, advised]]),
  serviceFeatures: new Map([[feature.id, feature]]),
});

const lint = async (services: Readonly<Record<string, unknown>>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-service-settings-lint-"));
  try {
    await writeFile(join(root, ".lando.yml"), emitYamlDocument({ name: "advised-app", services }));
    const result = await Effect.runPromise(
      Effect.flatMap(PluginRegistry, (registry) =>
        appConfigLint({
          cwd: root,
          templates: { modules: [], context: { env: {}, scope: "test", bootstrapLevel: "minimal" } },
        }).pipe(
          Effect.provideService(PluginRegistry, {
            ...registry,
            declaredProviderCapabilities: () => TestRuntimeProvider.capabilities,
          }),
        ),
      ).pipe(
        Effect.provide(
          Layer.merge(
            PluginRegistryLayer.layerWith({ app: false, user: false }, [plugin]),
            BunFileSystem.layer,
          ),
        ),
      ),
    );
    return { root, result };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("reports a feature's warnings at their authored fields and keeps the app valid and planned", async () => {
  const { root, result } = await lint({
    web: { type: "advised", ini: { "limit.size": "1M" } },
  });

  expect(result.valid).toBe(true);
  expect(result.skipped).toBeUndefined();
  const source = { file: join(root, ".lando.yml"), layer: "canonical" };
  expect(result.violations.filter(({ rule }) => rule === "service.settings")).toEqual([
    expect.objectContaining({
      reason: "acme.low",
      severity: "warning",
      path: ["services", "web", "ini", "limit.size"],
      message: "Too low.",
      suggestion: "Raise it.",
      source: expect.objectContaining({ ...source, path: ["services", "web", "ini", "limit.size"] }),
    }),
    expect.objectContaining({
      severity: "warning",
      path: ["services", "web", "ini"],
      message: "Unusual settings.",
      suggestion: "Check them.",
    }),
  ]);
});

test("reports the warnings beside another service's error", async () => {
  const { result } = await lint({
    web: { type: "advised", ini: { "limit.size": "1M" } },
    db: { type: "advised", webroot: "public" },
  });

  expect(result.valid).toBe(false);
  expect(result.violations.map(({ rule, path }) => [rule, path.slice(1).join(".")]).sort()).toEqual([
    ["landofile.service", "db.webroot"],
    ["service.settings", "web.ini"],
    ["service.settings", "web.ini.limit.size"],
  ]);
});
