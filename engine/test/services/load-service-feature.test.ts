import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginLoadError } from "@lando/sdk/errors";
import { type LandoPluginModule, definePlugin } from "@lando/sdk/plugins";
import { PluginManifest } from "@lando/sdk/schema";
import type { ServiceFeatureDefinition } from "@lando/sdk/services";
import { ConfigService, PluginRegistry } from "@lando/sdk/services";
import { Cause, Effect, Exit, Layer, Schema } from "effect";
import { loadServiceFeatures } from "../../src/planner/service-feature-input";
import * as PluginRegistryLayer from "../../src/plugins/registry";

const runWithPluginRegistry = <A, E>(
  effect: Effect.Effect<A, E, PluginRegistry>,
  modules: ReadonlyArray<LandoPluginModule> = [],
) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(PluginRegistryLayer.layerWith({ app: false, user: false }, modules))),
  );

const runExitWithPluginRegistry = <A, E>(effect: Effect.Effect<A, E, PluginRegistry>) =>
  Effect.runPromiseExit(
    effect.pipe(Effect.provide(PluginRegistryLayer.layerWith({ app: false, user: false }, []))),
  );

const configServiceFor = (userDataRoot: string) =>
  Layer.succeed(
    ConfigService,
    ConfigService.of({
      get: <K extends string>(key: K) =>
        Effect.succeed(key === "userDataRoot" ? (userDataRoot as never) : (undefined as never)),
      getEffective: () => Effect.succeed({} as never),
    } as never),
  );

describe("PluginRegistry.loadServiceFeature", () => {
  test("fails for an unknown bundled service feature", async () => {
    const exit = await runExitWithPluginRegistry(
      Effect.flatMap(PluginRegistry, (registry) => registry.loadServiceFeature("does-not-exist")),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    const failure = Cause.findErrorOption(exit.cause);
    expect(failure._tag).toBe("Some");
    if (failure._tag === "Some") {
      expect(failure.value).toBeInstanceOf(PluginLoadError);
      if (failure.value instanceof PluginLoadError) {
        expect(failure.value.message).toBe("Service feature does-not-exist is not registered.");
        expect(failure.value.remediation).toBe(
          "Install or enable a plugin that contributes service feature does-not-exist, then retry.",
        );
      }
    }
  });

  test("names the requesting service type for a missing feature", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.flatMap(PluginRegistry, (registry) =>
        loadServiceFeatures(registry, {
          baseDefaultIds: [],
          featureRefs: [{ id: "app-b.env" }],
          serviceTypeId: "app-b",
        }),
      ).pipe(Effect.provide(PluginRegistryLayer.layerWith({ app: false, user: false }, []))),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    const failure = Cause.findErrorOption(exit.cause);
    expect(failure._tag).toBe("Some");
    if (failure._tag === "Some" && failure.value instanceof PluginLoadError) {
      expect(failure.value.message).toBe(
        "Service feature app-b.env requested by service type app-b is not registered.",
      );
      expect(failure.value.remediation).toContain("Install or enable a plugin");
      expect(failure.value.remediation).not.toContain("bundled");
    } else {
      throw new Error("expected PluginLoadError");
    }
  });

  test("loads service feature contributions from bundled plugins", async () => {
    const feature: ServiceFeatureDefinition = {
      id: "test.feat",
      priority: 100,
      apply: () => Effect.void,
    };
    const extraBundledPlugin = definePlugin({
      name: "@example/service-features",
      manifest: Schema.decodeUnknownSync(PluginManifest)({
        name: "@example/service-features",
        version: "1.0.0",
        api: 4,
        entry: "index.js",
        contributes: { serviceFeatures: ["test.feat"] },
      }),
      serviceFeatures: new Map([["test.feat", feature]]),
    });

    const loaded = await runWithPluginRegistry(
      Effect.flatMap(PluginRegistry, (registry) => registry.loadServiceFeature("test.feat")),
      [extraBundledPlugin],
    );

    expect(loaded).toBe(feature);
  });

  test("loads service feature contributions from linked user plugins", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-load-service-feature-"));
    try {
      const userDataRoot = join(root, "data");
      const pluginRoot = join(root, "plugin");
      const registryEntry = join(userDataRoot, "plugins", "lando-plugin-service-feature");
      await mkdir(pluginRoot, { recursive: true });
      await mkdir(join(userDataRoot, "plugins"), { recursive: true });
      await writeFile(
        join(pluginRoot, "package.json"),
        `${JSON.stringify(
          {
            name: "lando-plugin-service-feature",
            version: "1.0.0",
            type: "module",
            landoPlugin: {
              name: "lando-plugin-service-feature",
              version: "1.0.0",
              api: 4,
              entry: "index.js",
              contributes: { serviceFeatures: ["test.external-service-feature"] },
            },
          },
          null,
          2,
        )}\n`,
      );
      await writeFile(
        join(pluginRoot, "index.js"),
        [
          "export const feature = { id: 'test.external-service-feature', priority: 100, apply: () => undefined };",
          "export const serviceFeatures = new Map([[feature.id, feature]]);",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(userDataRoot, "plugins", "registry.json"),
        `${JSON.stringify(
          {
            "lando-plugin-service-feature": {
              name: "lando-plugin-service-feature",
              version: "1.0.0",
              path: registryEntry,
              source: "linked",
              linkedPath: pluginRoot,
            },
          },
          null,
          2,
        )}\n`,
      );
      await Bun.$`ln -s ${pluginRoot} ${registryEntry}`;

      const registryLayer = PluginRegistryLayer.layerWith({ app: false, bundled: false }).pipe(
        Layer.provide(configServiceFor(userDataRoot)),
      );

      const loaded = await Effect.runPromise(
        Effect.flatMap(PluginRegistry, (registry) =>
          registry.loadServiceFeature("test.external-service-feature"),
        ).pipe(Effect.provide(registryLayer)),
      );

      expect(loaded.id).toBe("test.external-service-feature");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("findExternalServiceFeature identity guard", () => {
  test("rejects a feature registered under another id or with a non-finite priority", async () => {
    const { findExternalServiceFeature } = await import("../../src/plugins/plugin-discovery");
    const pluginWith = (feature: unknown) =>
      ({
        source: "user",
        manifest: { name: "@example/x" },
        module: { serviceFeatures: new Map([["wanted", feature]]) },
      }) as never;
    const base = { id: "wanted", priority: 1, apply: () => Effect.void };
    expect(findExternalServiceFeature([pluginWith(base)], "wanted")).toBe(base);
    expect(findExternalServiceFeature([pluginWith({ ...base, id: "other" })], "wanted")).toBeUndefined();
    expect(
      findExternalServiceFeature([pluginWith({ ...base, priority: Number.NaN })], "wanted"),
    ).toBeUndefined();
    expect(
      findExternalServiceFeature([pluginWith({ ...base, declareEndpoints: "nope" })], "wanted"),
    ).toBeUndefined();
  });
});
