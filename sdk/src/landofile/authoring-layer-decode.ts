import { Effect, Schema } from "effect";
import { mapFailures } from "../command-result/failure.ts";
import { LandofileValidationError } from "../errors/landofile.ts";
import { LANDOFILE_EDITOR_SCHEMA_URL } from "../schema/editor.ts";
import { LandofileAuthoringFragmentNative, LandofileAuthoringShape } from "../schema/landofile-authoring.ts";
import { validationIssuesFromCause } from "../schema/validation-issue.ts";
import { decodeLandofileLayer, keyNameOnlyRemediation } from "./layer-decode.ts";
import { isLegacyTagged } from "./legacy/contract.ts";
import { isLando4WithoutSignals } from "./legacy/signals.ts";
import { mergeLandofiles } from "./overlay-merge.ts";
import { type ParseOptions, parseLandofile } from "./parser.ts";
import { isPlainRecord } from "./record.ts";

const invalid = (file: string, input: unknown) => (cause: unknown) => {
  const issues = validationIssuesFromCause(cause, { input });
  return new LandofileValidationError({
    file,
    message: "Invalid Landofile authoring layer.",
    remediation: keyNameOnlyRemediation(issues) ?? "Fix each listed authored value.",
    issues,
  });
};

const decodeFragment = (file: string, input: unknown) =>
  decodeLandofileLayer(file, input, (plain) =>
    Schema.decodeUnknownEffect(LandofileAuthoringFragmentNative)(plain, {
      onExcessProperty: "error",
      errors: "all",
    }).pipe(
      Effect.flatMap(Schema.encodeEffect(LandofileAuthoringFragmentNative)),
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))),
      mapFailures(invalid(file, plain)),
    ),
  );

/** Validate native authoring structure and require complete values only in the merged prefix. */
export const decodeLandofileAuthoringLayer = (
  file: string,
  input: unknown,
  lower: Readonly<Record<string, unknown>> = {},
) =>
  decodeFragment(file, input).pipe(
    Effect.tap((layer) => {
      const merged = mergeLandofiles([lower, layer]);
      return Schema.decodeUnknownEffect(LandofileAuthoringShape)(merged, {
        onExcessProperty: "error",
        errors: "all",
      }).pipe(mapFailures(invalid(file, merged)));
    }),
  );

/** Read one file as a Lando 4 layer by itself, so a value other files complete is not an error. */
export const readLandofileFragment = (options: ParseOptions) =>
  parseLandofile(options).pipe(Effect.flatMap((value) => decodeFragment(options.file, value)));

/** The id of a recipe mapping, also when a merge directive wraps it. Lando 3 named recipes with a string. */
export const authoredRecipeId = (landofile: unknown): string | undefined => {
  const authored = isPlainRecord(landofile) ? landofile.recipe : undefined;
  const recipe = isLegacyTagged(authored) ? authored.value : authored;
  return isPlainRecord(recipe) && typeof recipe.id === "string" ? recipe.id : undefined;
};

/**
 * Whether a file says it is Lando 4, valid or not: it has the header Lando writes, a recipe mapping, or
 * a `lando` version range or service `routes` beside `proxy` without a Lando 3 signal.
 */
export const isMarkedLando4 = (content: string, value: unknown): boolean =>
  content.startsWith(`# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}`) ||
  authoredRecipeId(value) !== undefined ||
  isLando4WithoutSignals(value);
