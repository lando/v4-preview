import { evaluateTemplateEither, parseLandofileValueEither } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import { Result } from "effect";

/** The text a translated value reads back as when Lando 4 loads it, or undefined if it is not literal text. */
export const literalTextAt = (fragment: unknown, path: readonly string[]): string | undefined => {
  let current = fragment;
  for (const key of path) current = isPlainRecord(current) ? current[key] : undefined;
  if (typeof current !== "string") return undefined;
  const parsed = parseLandofileValueEither(current, { filePath: ".lando.yml" });
  if (Result.isFailure(parsed)) return undefined;
  const evaluated = evaluateTemplateEither(parsed.success, {});
  return Result.isSuccess(evaluated) && typeof evaluated.success === "string" ? evaluated.success : undefined;
};
