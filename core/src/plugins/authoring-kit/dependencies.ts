import { AUTHORING_KIT_PACKAGES, sdkVendorSpecifier, typescriptPlatformPackage } from "./catalog.ts";
import type { KitDescriptor } from "./descriptor.ts";

export interface AuthoringManifestPins {
  /** Direct development dependencies: the vendored SDK and every non-alias kit package. */
  readonly devDependencies: Readonly<Record<string, string>>;
  /** Aliased packages, scoped to the one dependency edge that pulls them in. */
  readonly overrides: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

/**
 * The manifest a managed project carries: the vendored SDK plus every non-platform kit
 * package at the exact version this Lando installs. The compiler's own optional dependency
 * chooses the host's native package, so it is never pinned directly, and an aliased package
 * is declared as an exact scoped override because a direct pin would also publish the
 * alias's `bin` entries (two `tsc` commands in `node_modules/.bin`).
 */
export const authoringManifestPins = (descriptor: KitDescriptor): AuthoringManifestPins => {
  const platform = typescriptPlatformPackage(descriptor.target);
  const devDependencies: Record<string, string> = {
    "@lando/sdk": sdkVendorSpecifier(descriptor.sdkDigest),
  };
  const overrides: Record<string, Record<string, string>> = {};
  for (const pkg of descriptor.packages) {
    if (pkg.name === "@lando/sdk" || pkg.name === platform) continue;
    const spec = AUTHORING_KIT_PACKAGES.find((candidate) => candidate.name === pkg.name);
    if (spec?.aliasTarget !== undefined && spec.aliasOwner !== undefined) {
      overrides[spec.aliasOwner] ??= {};
      const edge = overrides[spec.aliasOwner];
      if (edge !== undefined) edge[pkg.name] = `npm:${spec.aliasTarget}@${pkg.version}`;
      continue;
    }
    devDependencies[pkg.name] = pkg.version;
  }
  return { devDependencies, overrides };
};
