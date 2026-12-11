import { loadWorkspaceAuthoringKit } from "../core/src/plugins/authoring-kit/plan-source.ts";

/** Inventory the actual package files the build packer carries, including vendored npm packages. */
export const authoringKitComponents = async (
  target: string,
): Promise<ReadonlyArray<Record<string, unknown>>> => {
  const kit = await loadWorkspaceAuthoringKit({ target });
  const payload = await kit.payload();
  if (payload.kind !== "files") throw new Error("Release SBOM requires the workspace authoring kit.");
  const components = new Map<string, Record<string, unknown>>();
  for (const file of payload.files) {
    if (!file.path.startsWith("nm/") || !file.path.endsWith("/package.json")) continue;
    const contents =
      file.bytes !== undefined
        ? new TextDecoder().decode(file.bytes)
        : file.source !== undefined
          ? await Bun.file(file.source).text()
          : undefined;
    if (contents === undefined) throw new Error(`Missing authoring kit file ${file.path}.`);
    const metadata: unknown = JSON.parse(contents);
    if (typeof metadata !== "object" || metadata === null) continue;
    if (!("name" in metadata) || !("version" in metadata)) continue;
    const { name, version } = metadata;
    if (typeof name !== "string" || typeof version !== "string")
      throw new Error(`${file.path} has invalid package metadata.`);
    if (name === "@lando/sdk") continue; // Already a component of the enclosing Lando artifact.
    components.set(`${name}@${version}`, {
      type: "library",
      name,
      version,
      ...("license" in metadata && typeof metadata.license === "string"
        ? { licenses: [{ license: { id: metadata.license } }] }
        : {}),
    });
  }
  return [...components.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, component]) => component);
};
