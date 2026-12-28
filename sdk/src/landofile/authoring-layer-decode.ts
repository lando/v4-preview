import { Effect, Schema } from "effect";
import { mapFailures } from "../command-result/failure.ts";
import { LandofileValidationError } from "../errors/landofile.ts";
import { LandofileAuthoringFragmentNative, LandofileAuthoringShape } from "../schema/landofile-authoring.ts";
import { validationIssuesFromCause } from "../schema/validation-issue.ts";
import { decodeLandofileLayer, keyNameOnlyRemediation } from "./layer-decode.ts";
import { mergeLandofiles } from "./overlay-merge.ts";

/** Validate native authoring structure and require complete values only in the merged prefix. */
export const decodeLandofileAuthoringLayer = (
  file: string,
  input: unknown,
  lower: Readonly<Record<string, unknown>> = {},
) => {
  const invalid = (input: unknown) => (cause: unknown) => {
    const issues = validationIssuesFromCause(cause, { input });
    return new LandofileValidationError({
      file,
      message: "Invalid Landofile authoring layer.",
      remediation: keyNameOnlyRemediation(issues) ?? "Fix each listed authored value.",
      issues,
    });
  };
  return decodeLandofileLayer(file, input, (plain) =>
    Schema.decodeUnknownEffect(LandofileAuthoringFragmentNative)(plain, {
      onExcessProperty: "error",
      errors: "all",
    }).pipe(
      Effect.flatMap(Schema.encodeEffect(LandofileAuthoringFragmentNative)),
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))),
      mapFailures(invalid(plain)),
    ),
  ).pipe(
    Effect.tap((layer) => {
      const merged = mergeLandofiles([lower, layer]);
      return Schema.decodeUnknownEffect(LandofileAuthoringShape)(merged, {
        onExcessProperty: "error",
        errors: "all",
      }).pipe(mapFailures(invalid(merged)));
    }),
  );
};
