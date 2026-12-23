import { describe, expect, test } from "bun:test";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import { type AppFeatureDefinition, PluginRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { BUNDLED_PLUGIN_MODULES } from "../../src/plugins/generated/bundled.ts";

/**
 * Bundled app features explicitly permitted to omit `mutates` (writing every
 * selected service). Each entry maps a feature id to the reason it genuinely
 * needs to write its entire selection.
 */
const WRITE_ALL_SELECTED_ALLOWLIST: Readonly<Record<string, string>> = {};

interface DiscoveredAppFeature {
  readonly plugin: string;
  readonly id: string;
  readonly definition: AppFeatureDefinition;
}

const discoverBundledAppFeatures = (): Promise<ReadonlyArray<DiscoveredAppFeature>> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const registry = yield* PluginRegistry;
      const manifests = yield* registry.list;
      const features: DiscoveredAppFeature[] = [];
      for (const manifest of manifests) {
        for (const entry of manifest.contributes?.appFeatures ?? []) {
          const id = typeof entry === "string" ? entry : entry.id;
          const { definition } = yield* registry.loadAppFeature(id);
          features.push({ plugin: String(manifest.name), id, definition });
        }
      }
      return features;
    }).pipe(
      Effect.provide(PluginRegistryLayer.layerWith({ app: false, user: false }, BUNDLED_PLUGIN_MODULES)),
    ),
  );

describe("bundled app-feature mutates guard (#4027)", () => {
  test("every bundled app feature declares mutates or has a reasoned allowlist entry", async () => {
    const discovered = await discoverBundledAppFeatures();
    expect(discovered.length).toBeGreaterThan(0);

    const moduleFeatureIds = new Set<string>();
    for (const module of BUNDLED_PLUGIN_MODULES) {
      for (const id of module.appFeatures?.keys() ?? []) moduleFeatureIds.add(id);
    }
    const discoveredIds = new Set(discovered.map((entry) => entry.id));
    expect([...moduleFeatureIds].sort()).toEqual([...discoveredIds].sort());

    const missing: string[] = [];
    for (const { plugin, id, definition } of discovered) {
      if (definition.mutates !== undefined) continue;
      const reason = WRITE_ALL_SELECTED_ALLOWLIST[id];
      if (reason === undefined || reason.trim().length === 0) missing.push(`${plugin}:${id}`);
    }
    expect(missing).toEqual([]);

    for (const [id, reason] of Object.entries(WRITE_ALL_SELECTED_ALLOWLIST)) {
      expect(discoveredIds.has(id)).toBe(true);
      expect(reason.trim().length).toBeGreaterThan(0);
    }
  });
});
