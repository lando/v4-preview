import { basename, join } from "node:path";
import { folderNameOrigin } from "@lando/landofile/app-name";
import { authoredDocumentFrom } from "@lando/landofile/provenance";
import { type AbsolutePath, type LandofileLayer, LoadScopedLandofile } from "@lando/sdk/schema";

/** The Landofile the loader returns: `name` authored in `file`, or the folder's when none is set. */
export const landofileNamed = (
  root: AbsolutePath,
  name: string | undefined,
  layer: LandofileLayer,
  file: string,
) => {
  const path = join(root, file);
  const document = { name: name ?? basename(root), services: {} };
  const { provenance } = authoredDocumentFrom(document, { file: path, layer, path: [] });
  const { origins } = provenance;
  const fromFolder = { source: folderNameOrigin(path, layer), deleted: false, children: new Map() };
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
