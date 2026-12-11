import { realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { loadWorkspaceAuthoringKit } from "../core/src/plugins/authoring-kit/plan-source.ts";

interface AuthoringKitNpmPackage {
  readonly root: string;
  readonly name: string;
  readonly version: string;
  readonly license?: string;
}

/** Inventory the actual package files the build packer carries, including vendored npm packages. */
export const authoringKitNpmPackages = async (target: string): Promise<readonly AuthoringKitNpmPackage[]> => {
  const kit = await loadWorkspaceAuthoringKit({ target });
  const payload = await kit.payload();
  if (payload.kind !== "files") throw new Error("Release inventory requires the workspace authoring kit.");
  const packages: AuthoringKitNpmPackage[] = [];
  for (const file of payload.files) {
    if (!file.path.startsWith("nm/") || !file.path.endsWith("/package.json")) continue;
    // The first-party SDK is generated from source rather than copied from an npm package.
    if (file.path === "nm/@lando/sdk/package.json") continue;
    if (file.source === undefined) throw new Error(`Missing authoring kit package source for ${file.path}.`);
    const metadata: unknown = await Bun.file(file.source).json();
    if (typeof metadata !== "object" || metadata === null) continue;
    if (!("name" in metadata) || !("version" in metadata)) continue;
    const { name, version } = metadata;
    if (typeof name !== "string" || typeof version !== "string")
      throw new Error(`${file.path} has invalid package metadata.`);
    packages.push({
      root: await realpath(dirname(file.source)),
      name,
      version,
      ...("license" in metadata && typeof metadata.license === "string" ? { license: metadata.license } : {}),
    });
  }
  return packages;
};

export const authoringKitComponents = async (
  target: string,
): Promise<ReadonlyArray<Record<string, unknown>>> => {
  const components = new Map<string, Record<string, unknown>>();
  for (const { name, version, license } of await authoringKitNpmPackages(target)) {
    components.set(`${name}@${version}`, {
      type: "library",
      name,
      version,
      ...(license === undefined ? {} : { licenses: [{ license: { id: license } }] }),
    });
  }
  return [...components.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, component]) => component);
};
