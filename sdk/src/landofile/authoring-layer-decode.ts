import { Effect, Schema } from "effect";
import { mapFailures } from "../command-result/failure.ts";
import { LandofileValidationError } from "../errors/landofile.ts";
import { LandofileAuthoringFragmentNative, LandofileAuthoringShape } from "../schema/landofile-authoring.ts";
import { validationIssuesFromCause } from "../schema/validation-issue.ts";
import { decodeLandofileLayer } from "./layer-decode.ts";
import { mergeLandofiles } from "./overlay-merge.ts";

/** Validate native authoring structure and require complete values only in the merged prefix. */
export const decodeLandofileAuthoringLayer = (
  file: string,
  input: unknown,
  lower: Readonly<Record<string, unknown>> = {},
) => {
  const invalid = (cause: unknown) =>
    new LandofileValidationError({
      file,
      message: "Invalid Landofile authoring layer.",
      remediation: "Fix each listed authored value.",
      issues: validationIssuesFromCause(cause),
    });
  return decodeLandofileLayer(file, input, (plain) =>
    Schema.decodeUnknownEffect(LandofileAuthoringFragmentNative)(plain, {
      onExcessProperty: "error",
      errors: "all",
    }).pipe(
      Effect.flatMap(Schema.encodeEffect(LandofileAuthoringFragmentNative)),
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))),
      mapFailures(invalid),
    ),
  ).pipe(
    Effect.tap((layer) =>
      Schema.decodeUnknownEffect(LandofileAuthoringShape)(mergeLandofiles([lower, layer]), {
        onExcessProperty: "error",
        errors: "all",
      }).pipe(mapFailures(invalid)),
    ),
  );
};
