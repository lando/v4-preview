import { realpath, stat } from "node:fs/promises";
import { readDiskBunShellScript } from "@lando/landofile/bun-sh-source";
import {
  landofileLayerPaths,
  makeAppDiscoveryResolver,
  observeLandofileLayers,
  representativeLandofileLayer,
} from "@lando/landofile/traversal-policy";
import { type PathInputs, isPathWithin, makeLandoPaths } from "@lando/paths";
import { appIdentityKey } from "@lando/sdk/digest";
import { readJsonState } from "@lando/state-store/read-json";
import {
  APP_DATA_NAME_VERSIONS,
  appDataIdentityKey,
  appDataIdentityLocation,
} from "../planner/data-identity-location.ts";
import type { AppCommandIndexPayload } from "./command-index.ts";
import { readIndexedCommands, verifyAppCommandIndex } from "./command-index-freshness.ts";
import { isMissingFile, readAppCommandCacheSource } from "./command-index-source.ts";

export type ColdAppCommandIndex =
  | { readonly status: "fresh"; readonly appRoot: string; readonly payload: AppCommandIndexPayload }
  | {
      readonly status: "unproven";
      readonly appRoot: string;
      readonly aliasPolicy?: AppCommandIndexPayload["aliasPolicy"];
    }
  | { readonly status: "outside" };

const exists = async (path: string): Promise<boolean> =>
  (
    await stat(path).catch((cause: unknown) => {
      if (isMissingFile(cause)) return undefined;
      throw cause;
    })
  )?.isFile() === true;

/**
 * Never refresh or execute project code. Only an indexed script's content change
 * permits a partial result: omit its canonical id, keep proven entries and services.
 * A missing indexed script or other failed freshness check makes the app unproven.
 */
export const readColdAppCommandIndex = async (input: {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly paths: PathInputs;
}): Promise<ColdAppCommandIndex> => {
  let appRoot = input.cwd;
  let aliasPolicy: AppCommandIndexPayload["aliasPolicy"];
  const unproven = (): ColdAppCommandIndex => ({
    status: "unproven",
    appRoot,
    ...(aliasPolicy === undefined ? {} : { aliasPolicy }),
  });
  try {
    const paths = makeLandoPaths(input.paths);
    const discovered = await makeAppDiscoveryResolver({
      exists,
      excluded: (directory) => directory === paths.globalAppRoot || isPathWithin(paths.scratchDir, directory),
    }).resolve(input.cwd);
    if (discovered.kind === "stopped") return { status: "outside" };
    appRoot = discovered.directory;
    const indexed = await readIndexedCommands(paths.roots.userCacheRoot, appRoot);
    if (indexed.status !== "decoded") return unproven();
    const { payload } = indexed;
    aliasPolicy = payload.aliasPolicy;
    const layers = await observeLandofileLayers(landofileLayerPaths(appRoot), exists);
    if (layers.kind === "conflict") return unproven();
    const representative = representativeLandofileLayer(layers.layers);
    if (representative === undefined) return unproven();
    const ownerKey = appIdentityKey("owner", await realpath(appRoot));
    const frame = await readJsonState(paths.roots.userDataRoot, {
      ...appDataIdentityLocation(appDataIdentityKey(ownerKey)),
      versions: APP_DATA_NAME_VERSIONS,
    });
    let recordedDataName: string | null = null;
    if (frame !== null) {
      const record = frame.data;
      if (
        record === null ||
        typeof record !== "object" ||
        !("name" in record) ||
        typeof record.name !== "string"
      )
        return unproven();
      recordedDataName = record.name;
    }
    const source = await readAppCommandCacheSource(representative.filePath, layers.layers, recordedDataName);
    const result = await verifyAppCommandIndex({
      payload,
      source,
      env: input.env,
      scripts: { read: readDiskBunShellScript, changed: async () => "drop" },
    });
    return result.status === "fresh" ? { ...result, appRoot } : unproven();
  } catch {
    // This optional read-only source must not prevent other completion candidates.
    return unproven();
  }
};
