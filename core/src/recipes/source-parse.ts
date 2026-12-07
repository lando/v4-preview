import { decodeOrFail } from "@lando/landofile/decode";
import { RecipeManifestValidationError } from "@lando/sdk/errors";
import { encodeLandofileSourceValue } from "@lando/sdk/landofile";
import { RecipeSource, type ValidationIssue, validationIssuesFromCause } from "@lando/sdk/schema";
import { Effect } from "effect";
import { parseRecipeYaml } from "./manifest/parser";

/**
 * The summary names the count only. Renderers print each issue from
 * `issues`, redacting its path and message apart, so a composed
 * `<path>: <message>` copy here would be rescanned as free text.
 */
export const invalidRecipeMessage = (label: string, issues: ReadonlyArray<ValidationIssue>): string =>
  `${label} is invalid (${issues.length} ${issues.length === 1 ? "issue" : "issues"}).`;

export const validateRecipeSourceObject = (source: string, value: unknown) =>
  decodeOrFail(RecipeSource, (cause) => {
    const issues = validationIssuesFromCause(cause);
    return new RecipeManifestValidationError({
      source,
      message: invalidRecipeMessage(source.split(/[\\/]/).at(-1) ?? source, issues),
      issues,
    });
  })(encodeLandofileSourceValue(value), { onExcessProperty: "error", errors: "all" });

/** Author boundary only: authored snapshots/prompts are rejected, never adapted. */
export const parseRecipeSource = (source: string, content: string) =>
  parseRecipeYaml({ source, content }).pipe(
    Effect.flatMap((value) => validateRecipeSourceObject(source, value)),
  );
