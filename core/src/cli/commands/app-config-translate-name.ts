import { reservedAppNameError } from "@lando/landofile/app-resolution";
import { isPlainRecord } from "@lando/sdk/landofile";
import type { ConfigTranslateDiagnostic, ConfigTranslateOutput } from "@lando/sdk/schema";
import { layerOrder } from "./app-config-translate-document-set.ts";

/** Blocks a conversion whose app name Lando would refuse to load. */
export const reservedTranslatedNameDiagnostics = (
  outputs: ReadonlyArray<ConfigTranslateOutput>,
): ReadonlyArray<ConfigTranslateDiagnostic> => {
  const named = outputs
    .flatMap(({ fragment, sourceIds, targetLayer }) =>
      isPlainRecord(fragment) && typeof fragment.name === "string"
        ? [{ name: fragment.name, sourceId: sourceIds[0], order: layerOrder(targetLayer) }]
        : [],
    )
    .toSorted((a, b) => a.order - b.order)
    .at(-1);
  const sourceId = named?.sourceId;
  const reserved = named === undefined ? undefined : reservedAppNameError(named.name);
  if (sourceId === undefined || reserved === undefined) return [];
  return [
    {
      kind: "unsupported",
      sourceId,
      keyPath: ["name"],
      message: reserved.message,
      remediation: `Change the app name${reserved.suggested === undefined ? "" : `, for example to name: ${reserved.suggested}`}, then convert again.`,
    },
  ];
};
