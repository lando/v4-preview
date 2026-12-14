import { describe, expect, test } from "bun:test";

import { sdkVendorSpecifier, typescriptPlatformPackage } from "../../src/plugins/authoring-kit/catalog";
import { authoringManifestPins } from "../../src/plugins/authoring-kit/dependencies";
import { createSourceKit } from "./fixtures/authoring-kit-fixture";

describe("authoring manifest pins", () => {
  test("pins every non-platform kit package to the exact version this Lando installs", () => {
    // Given: a kit for the current release target.
    const kit = createSourceKit();

    // When
    const pins = authoringManifestPins(kit.descriptor);

    // Then: one exact pin per carried package, plus the vendored SDK.
    expect(pins.devDependencies["@lando/sdk"]).toBe(sdkVendorSpecifier(kit.sdkDigest));
    expect(pins.devDependencies).toMatchObject({
      effect: "4.2.1",
      "@types/bun": "1.4.5",
      typescript: "7.0.2",
      "@types/node": "24.13.3",
    });
    for (const [name, specifier] of Object.entries(pins.devDependencies)) {
      if (name === "@lando/sdk") continue;
      expect(specifier, `${name} must be an exact version`).toMatch(/^\d+\.\d+\.\d+$/u);
    }
    // No range, tag, or workspace reference may reach a project that installs on its own.
    for (const specifier of Object.values(pins.devDependencies))
      expect(specifier).not.toMatch(/[~^*]|catalog:|workspace:/u);
  });

  test("scopes an aliased package to the dependency edge that pulls it in", () => {
    // Given: the TypeScript 6 compiler, which installs from the `typescript` package.
    const kit = createSourceKit();

    // When
    const pins = authoringManifestPins(kit.descriptor);

    // Then: the alias is an exact override edge, never a direct pin with its own bins.
    expect(pins.overrides).toEqual({
      "@typescript/typescript6": { "@typescript/old": "npm:typescript@6.0.3" },
    });
    expect(Object.keys(pins.devDependencies)).not.toContain("@typescript/old");
  });

  test("never pins the host's native compiler package directly", () => {
    // Given: a kit that carries the target's native TypeScript package.
    const kit = createSourceKit();

    // When
    const pins = authoringManifestPins(kit.descriptor);

    // Then: the compiler's own optional dependency chooses it, so no target leaks into the manifest.
    expect(Object.keys(pins.devDependencies)).not.toContain(typescriptPlatformPackage(kit.descriptor.target));
    expect(Object.keys(pins.devDependencies).sort()).toEqual([
      "@lando/sdk",
      "@types/bun",
      "@types/node",
      "@types/semver",
      "@typescript/typescript6",
      "bun-types",
      "effect",
      "semver",
      "typescript",
      "undici-types",
    ]);
  });
});
