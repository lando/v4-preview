import { isPlainRecord, legacyLandofileSignals, parseLegacyLandofile } from "@lando/sdk/landofile";
import type { ConfigTranslateDocument } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { LANDO3_LAYER_BASENAMES } from "./contract.ts";
import { mapping } from "./lowering-contract.ts";
import { documentBasename } from "./source-layers.ts";

export type Lando3Signal =
  | ReturnType<typeof legacyLandofileSignals>["signals"][number]
  | "recipe-layer"
  | "l337";

const YAML_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "application/yaml",
  "application/x-yaml",
  "text/yaml",
  "text/x-yaml",
]);
/** Pure snapshot inspection: the synchronous legacy parser retains tags as data. */
export const lando3Signals = (document: ConfigTranslateDocument): ReadonlyArray<Lando3Signal> => {
  if (!YAML_MEDIA_TYPES.has(document.mediaType)) return [];
  const file = document.path ?? String(document.sourceId);
  const parsed = Effect.runSync(
    parseLegacyLandofile({
      mode: "legacy",
      file,
      content: new TextDecoder().decode(document.bytes),
    }).pipe(Effect.result),
  );
  if (Result.isFailure(parsed)) return [];

  const signals: Lando3Signal[] = [...legacyLandofileSignals(parsed.success, "translation").signals];
  const { services } = mapping(parsed.success.value);
  if (Object.values(mapping(services)).some((service) => isPlainRecord(service) && service.type === "l337"))
    signals.push("l337");
  const basename = documentBasename(document);
  if (LANDO3_LAYER_BASENAMES.some(([layer, stem]) => layer === "recipe" && basename === `${stem}.yml`)) {
    signals.push("recipe-layer");
  }
  return signals;
};
