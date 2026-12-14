import { type AuthoringKitPackageSpec, typescriptPlatformPackage } from "./catalog.ts";

/** What one installed manifest says, as far as the kit's integrity depends on it. */
export interface KitManifestFacts {
  readonly spec: AuthoringKitPackageSpec;
  readonly manifestName: string;
  readonly version: string;
  readonly dependencies: readonly string[];
  readonly optionalDependencies: readonly string[];
}

/**
 * Refuse a kit whose package manifests need something the kit does not carry. A dependency
 * added upstream must fail the build, not surface as an unresolvable import for authors.
 */
export const validateKitClosure = (facts: readonly KitManifestFacts[], target: string): void => {
  const carried = new Set(facts.map((entry) => entry.spec.name));
  const platformPackage = typescriptPlatformPackage(target);
  for (const entry of facts) {
    const expectedName = entry.spec.aliasTarget ?? entry.spec.name;
    if (entry.manifestName !== expectedName)
      throw new Error(
        `The authoring kit resolves ${entry.spec.name} to ${entry.manifestName}@${entry.version}; expected ${expectedName}. Check the alias in bun.lock.`,
      );
    for (const dependency of entry.dependencies) {
      if (carried.has(dependency)) continue;
      throw new Error(
        `The authoring kit is incomplete: ${entry.spec.name}@${entry.version} requires ${dependency}, which the kit does not carry. Add it to AUTHORING_KIT_PACKAGES.`,
      );
    }
    if (entry.spec.name === "@typescript/native") {
      if (!entry.optionalDependencies.includes(platformPackage))
        throw new Error(
          `${entry.spec.name}@${entry.version} does not offer ${platformPackage} for target ${target}; the kit cannot carry a compiler for it.`,
        );
      const platform = facts.find((candidate) => candidate.spec.name === platformPackage);
      if (platform === undefined || platform.version !== entry.version)
        throw new Error(
          `${platformPackage} must match ${entry.spec.name}@${entry.version}; found ${platform?.version ?? "nothing"}. Refresh bun.lock.`,
        );
    }
  }
};
