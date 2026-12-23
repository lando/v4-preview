import { legacyLandofileSignals, parseLegacyLandofile } from "@lando/sdk/landofile";
import type {
  ConfigTranslateDetectInput,
  ConfigTranslateDocument,
  ConfigTranslateMatch,
} from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import {
  LANDO3_LAYER_BASENAMES,
  LANDO3_SOURCE_LAYERS,
  LANDO3_TRANSLATOR_ID,
  type Lando3SourceLayer,
} from "./contract.ts";

export { LANDO3_TRANSLATOR_ID } from "./contract.ts";

export type Lando3Signal = ReturnType<typeof legacyLandofileSignals>["signals"][number] | "recipe-layer";

const YAML_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "application/yaml",
  "application/x-yaml",
  "text/yaml",
  "text/x-yaml",
]);
const RECIPE_LAYER: Lando3SourceLayer = "recipe";
const documentBasename = (document: ConfigTranslateDocument): string | undefined =>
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
// These four top-level keys can survive hand migration, so alone they are only
// likely. Every other signal is a legacy structural spelling or recipe-layer
// filename and is exact; neither catalog versions nor a missing runtime qualify.
const WEAK_SIGNALS: ReadonlySet<Lando3Signal> = new Set(["compose", "plugin-dirs", "plugins", "excludes"]);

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
  const basename = documentBasename(document);
  if (LANDO3_LAYER_BASENAMES.some(([layer, stem]) => layer === RECIPE_LAYER && basename === `${stem}.yml`)) {
    signals.push("recipe-layer");
  }
  return signals;
};

export const detectLando3 = (
  input: ConfigTranslateDetectInput,
): Effect.Effect<ReadonlyArray<ConfigTranslateMatch>, never> =>
  Effect.sync(() => {
    const matched = input.documents
      .map((document) => ({ document, signals: lando3Signals(document) }))
      .filter(({ signals }) => signals.length > 0);
    if (matched.length === 0) return [];
    const signals = [...new Set(matched.flatMap((entry) => entry.signals))];
    return [
      {
        translator: LANDO3_TRANSLATOR_ID,
        sourceIds: matched.map(({ document }) => document.sourceId),
        confidence: signals.some((signal) => !WEAK_SIGNALS.has(signal)) ? "exact" : "likely",
        summary: `Lando 3 signals: ${signals.join(", ")}.`,
      },
    ];
  });
