import { dirname, join, resolve } from "node:path";
import { type PathInputs, isPathWithin, makeLandoPaths } from "@lando/paths";

export const LANDOFILE_LAYER_POSITIONS = [
  { layer: "base", order: 0, basename: ".lando.base" },
  { layer: "dist", order: 1, basename: ".lando.dist" },
  { layer: "upstream", order: 2, basename: ".lando.upstream" },
  { layer: "canonical", order: 3, basename: ".lando" },
  { layer: "local", order: 4, basename: ".lando.local" },
  { layer: "user", order: 5, basename: ".lando.user" },
] as const;
type LayerLayout = (typeof LANDOFILE_LAYER_POSITIONS)[number];
export interface LandofileLayerPosition {
  readonly layer: LayerLayout["layer"];
  readonly order: LayerLayout["order"];
  readonly basename: string;
}
type LayerPaths = LandofileLayerPosition & {
  readonly yamlPath: string;
  readonly typescriptPath: string;
};
export type PresentLandofileLayer = LandofileLayerPosition & { readonly filePath: string };
export const LANDOFILE_BASENAMES = LANDOFILE_LAYER_POSITIONS.map(({ basename }) => basename);

export const landofileLayerPaths = (appRoot: string): readonly LayerPaths[] =>
  LANDOFILE_LAYER_POSITIONS.map((position) => ({
    ...position,
    yamlPath: join(appRoot, `${position.basename}.yml`),
    typescriptPath: join(appRoot, `${position.basename}.ts`),
  }));

const fileExists = (path: string): Promise<boolean> => Bun.file(path).exists();

export const observeLandofileLayerForms = (
  { yamlPath, typescriptPath }: Pick<LayerPaths, "yamlPath" | "typescriptPath">,
  exists = fileExists,
): Promise<readonly [boolean, boolean]> => Promise.all([exists(yamlPath), exists(typescriptPath)]);

export const observeLandofileLayers = async (
  positions: readonly LayerPaths[],
  exists = fileExists,
): Promise<
  | { readonly kind: "present"; readonly layers: readonly PresentLandofileLayer[] }
  | { readonly kind: "conflict"; readonly position: LayerPaths }
> => {
  const presence = await Promise.all(
    positions.map(async (position) => ({
      position,
      forms: await observeLandofileLayerForms(position, exists),
    })),
  );
  const layers: PresentLandofileLayer[] = [];
  for (const {
    position,
    forms: [yaml, typescript],
  } of presence) {
    if (yaml && typescript) return { kind: "conflict", position };
    if (yaml || typescript)
      layers.push({ ...position, filePath: yaml ? position.yamlPath : position.typescriptPath });
  }
  return { kind: "present", layers };
};

export const representativeLandofileLayer = (
  layers: readonly PresentLandofileLayer[],
): PresentLandofileLayer | undefined => layers.find((layer) => layer.layer === "canonical") ?? layers[0];

export const DISCOVERY_PARENT_BOUND = 64;

export type DiscoveryResult =
  | { readonly kind: "found"; readonly cwd: string; readonly directory: string }
  | {
      readonly kind: "stopped";
      readonly cwd: string;
      readonly directory: string;
      readonly reason: "marker" | "bound" | "root" | "excluded";
    };

export interface TraversalAccess {
  readonly exists: (path: string) => Promise<boolean>;
  readonly excluded: (directory: string) => boolean;
}

/** Check the starting directory plus at most 64 parents. Presence wins over a stop marker. */
export const walkAppDirectories = async (cwd: string, access: TraversalAccess): Promise<DiscoveryResult> => {
  let directory = resolve(cwd);
  for (let parents = 0; ; parents++) {
    if (access.excluded(directory)) return { kind: "stopped", cwd, directory, reason: "excluded" };
    const present = await Promise.all(
      landofileLayerPaths(directory).map((position) => observeLandofileLayerForms(position, access.exists)),
    );
    if (present.some(([yaml, typescript]) => yaml || typescript)) return { kind: "found", cwd, directory };
    if (await access.exists(join(directory, ".lando.stop")))
      return { kind: "stopped", cwd, directory, reason: "marker" };
    const parent = dirname(directory);
    if (parent === directory) return { kind: "stopped", cwd, directory, reason: "root" };
    if (parents === DISCOVERY_PARENT_BOUND) return { kind: "stopped", cwd, directory, reason: "bound" };
    directory = parent;
  }
};

export interface AppDiscoveryResolver {
  readonly resolve: (cwd: string) => Promise<DiscoveryResult>;
}

/** The caller owns this memo and must discard it at the end of the operation. */
export const makeAppDiscoveryResolver = (
  access?: TraversalAccess,
  walk = walkAppDirectories,
  pathInputs?: PathInputs,
): AppDiscoveryResolver => {
  let paths: ReturnType<typeof makeLandoPaths> | undefined;
  const filesystem = access ?? {
    exists: fileExists,
    excluded: (directory: string) => {
      paths ??= makeLandoPaths(pathInputs);
      return directory === paths.globalAppRoot || isPathWithin(paths.scratchDir, directory);
    },
  };
  const results = new Map<string, Promise<DiscoveryResult>>();
  return {
    resolve: (cwd) => {
      const key = resolve(cwd);
      const previous = results.get(key);
      if (previous !== undefined) return previous;
      const result = walk(key, filesystem).then((found) => {
        if (found.kind === "found" && !results.has(found.directory))
          results.set(found.directory, Promise.resolve({ ...found, cwd: found.directory }));
        return found;
      });
      results.set(key, result);
      return result;
    },
  };
};
