import { decodeOrFail } from "@lando/landofile/decode";
import { RecipeManifestValidationError } from "@lando/sdk/errors";
import { encodeLandofileSourceValue } from "@lando/sdk/landofile";
import { RecipeSource, type ValidationIssue, validationIssuesFromCause } from "@lando/sdk/schema";
import { Effect, Predicate } from "effect";
import { parseRecipeYaml } from "./manifest/parser";

const sourceRemediation = (value: unknown): string | undefined => {
  if (!Predicate.isObject(value)) return undefined;
  const hints: string[] = [];
  if ("postInit" in value) {
    const actions = value.postInit;
    if (
      Array.isArray(actions) &&
      actions.length > 0 &&
      actions.every((entry) => Predicate.isObject(entry) && "type" in entry && entry.type === "message")
    ) {
      hints.push("Replace postInit messages with messages entries containing text and optional when.");
    } else {
      hints.push(
        "Remove postInit. Recipes never run actions; command and script automation belongs in project templates.",
      );
    }
  }
  if ("runs" in value || "fetchAllowlist" in value)
    hints.push(
      "Remove runs and fetchAllowlist. Recipe sources do not run commands or fetch URLs. Move automation to project templates.",
    );
  if (
    Array.isArray(value.files) &&
    value.files.some((file) => Predicate.isObject(file) && ("template" in file || "engine" in file))
  )
    hints.push(
      "Remove files[].template and files[].engine. To render a file, give its source a template suffix such as .tmpl for the Lando engine; other files copy byte for byte.",
    );
  return hints.length === 0 ? undefined : hints.join(" ");
};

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
      remediation:
        sourceRemediation(value) ?? "Correct the reported fields in the recipe manifest source file.",
    });
  })(encodeLandofileSourceValue(value), { onExcessProperty: "error", errors: "all" });

/** Author boundary only: authored snapshots/prompts are rejected, never adapted. */
export const parseRecipeSource = (source: string, content: string) =>
  parseRecipeYaml({ source, content }).pipe(
    Effect.flatMap((value) => validateRecipeSourceObject(source, value)),
  );
