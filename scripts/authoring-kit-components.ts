import { realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { kitAssetNames } from "../core/src/plugins/authoring-kit/catalog.ts";
import { loadWorkspaceAuthoringKit } from "../core/src/plugins/authoring-kit/plan-source.ts";

/** Inventory the actual package files the build packer carries, including vendored npm packages. */
export const authoringKitInventory = async (target: string) => {
  const kit = await loadWorkspaceAuthoringKit({ target });
  const payload = await kit.payload();
  if (payload.kind !== "files") throw new Error("Release inventory requires the workspace authoring kit.");
  const roots = new Set<string>();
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
    roots.add(await realpath(dirname(file.source)));
  }
  return { roots, archive: kitAssetNames(kit.descriptor.digest).archive };
};
