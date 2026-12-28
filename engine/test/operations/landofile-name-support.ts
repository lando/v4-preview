import { basename, join } from "node:path";
import { folderNameOrigin } from "@lando/landofile/app-name";
import { authoredDocumentFrom } from "@lando/landofile/provenance";
import { type AbsolutePath, type LandofileLayer, LoadScopedLandofile } from "@lando/sdk/schema";

/**
 * The Landofile the loader returns: `name` authored in `file`, or the folder's when `file` sets none or,
 * with `reset`, removes it.
 */
export const landofileNamed = (
  root: AbsolutePath,
  name: string | undefined,
  layer: LandofileLayer,
  file: string,
  reset = false,
) => {
  const path = join(root, file);
  const document = { name: name ?? basename(root), services: {} };
  const { provenance } = authoredDocumentFrom(document, { file: path, layer, path: [] });
  const { origins } = provenance;
  const fromFolder = folderNameOrigin({ file: path, layer }, reset);
  return {
    ...LoadScopedLandofile.make({
      stage: "load-scoped",
      document,
      pendingSites: [],
      context: { appRoot: root, env: {} },
    }),
    provenance:
      name === undefined
        ? { ...provenance, origins: { ...origins, children: new Map([["name", fromFolder]]) } }
        : provenance,
  };
};
