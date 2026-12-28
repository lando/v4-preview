import { mapFailures } from "@lando/sdk/command-result";
import { ConfigTranslateError } from "@lando/sdk/errors";
import { legacyLandofileLayout, parseLegacyLandofile } from "@lando/sdk/landofile";
import type { ConfigTranslateDocument } from "@lando/sdk/schema";
import { Effect } from "effect";
import { LANDO3_TRANSLATOR_ID, type Lando3Source, type Lando3TranslatorPorts } from "./contract.ts";
import { toMergedValue } from "./legacy-merge.ts";
import { sourceLayerForDocument } from "./source-layers.ts";

export const YAML_MEDIA_TYPES = new Set([
  "application/yaml",
  "application/x-yaml",
  "text/yaml",
  "text/x-yaml",
]);

export const translateError = (message: string, remediation: string): ConfigTranslateError =>
  new ConfigTranslateError({ message, translator: LANDO3_TRANSLATOR_ID, remediation });

/** Read a document as Lando 3 wrote it, keeping where each value came from. */
export const readSource = (document: ConfigTranslateDocument) => {
  const file = document.path ?? String(document.sourceId);
  const layer = sourceLayerForDocument(document);
  const content = new TextDecoder().decode(document.bytes);
  return parseLegacyLandofile({ mode: "legacy", file, content }).pipe(
    Effect.map((parsed) => {
      const value = toMergedValue({ document: parsed, sourceId: document.sourceId, layer });
      const hasComments =
        layer === "recipe" &&
        legacyLandofileLayout(content, parsed).some(
          ({ above, inline, below }) =>
            inline !== undefined || [...(above ?? []), ...(below ?? [])].some(Boolean),
        );
      return {
        parsed,
        source: { sourceId: document.sourceId, layer, file, value, hasComments } satisfies Lando3Source,
      };
    }),
  );
};

export const parseSource =
  (ports: Lando3TranslatorPorts) =>
  (document: ConfigTranslateDocument): Effect.Effect<Lando3Source, ConfigTranslateError> =>
    Effect.gen(function* () {
      const file = document.path ?? String(document.sourceId);
      if (!YAML_MEDIA_TYPES.has(document.mediaType)) {
        return yield* Effect.fail(
          translateError(
            `${file} is ${document.mediaType}, which is not a Lando 3 Landofile.`,
            "Select only YAML Lando 3 layers for conversion.",
          ),
        );
      }
      const { source } = yield* readSource(document).pipe(
        mapFailures((cause) =>
          translateError(
            // Parser messages quote source text, which may contain unknown credentials.
            ports.redactor.redactString(
              `Failed to read the Lando 3 layer ${file}${cause.line === undefined ? "" : ` at line ${cause.line}`}.`,
            ),
            ports.redactor.redactString(`${cause.remediation} Then run the conversion again.`),
          ),
        ),
      );
      return source;
    });
