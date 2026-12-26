import type { ConfigTranslateDocument } from "@lando/sdk/schema";
import { LANDO3_LAYER_BASENAMES, LANDO3_SOURCE_LAYERS, type Lando3SourceLayer } from "./contract.ts";

export const documentBasename = (document: ConfigTranslateDocument): string | undefined =>
  (document.path ?? String(document.sourceId)).replace(/\\/gu, "/").split("/").at(-1);

export const sourceLayerForDocument = (document: ConfigTranslateDocument): Lando3SourceLayer => {
  const basename = documentBasename(document);
  const namedLayer = LANDO3_LAYER_BASENAMES.find(
    ([, stem]) => basename === `${stem}.yml` || basename === `${stem}.yaml`,
  );
  return namedLayer?.[0] ?? LANDO3_SOURCE_LAYERS.find((layer) => layer === document.layerId) ?? "canonical";
};

const LANDO3_LAYER_FILES: ReadonlySet<string> = new Set(
  LANDO3_LAYER_BASENAMES.map(([, stem]) => `${stem}.yml`),
);

/**
 * Membership in the Lando 3 document set: the seven app-root `.yml` layers.
 * Core discovery also supplies compose files, JSON, `.yaml`, and nested apps.
 * Those are not layers, so translation must not parse or merge them.
 */
export const isAppRootLando3Layer = (document: ConfigTranslateDocument): boolean => {
  const name = (document.path ?? String(document.sourceId)).replace(/\\/gu, "/");
  return LANDO3_LAYER_FILES.has(name);
};
