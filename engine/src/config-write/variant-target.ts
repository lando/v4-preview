import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { type LandoCommandWarning, type ValidationIssuePath, validationIssue } from "@lando/sdk/schema";
import { Result } from "effect";
import { getAtPath } from "./dot-path.ts";

/** Target the authored file on this write attempt, independent of today's conditions. */
export const variantTarget = (
  tree: Record<string, unknown>,
  path: ValidationIssuePath,
  key: string,
  file: string,
): Result.Result<{ key: string; warnings: LandoCommandWarning[] }, LandofileWriteValidationError> => {
  const warnings: LandoCommandWarning[] = [];
  if (!Array.isArray(tree.variants) || path[0] === "variants") return Result.succeed({ key, warnings });
  const service = path.slice(0, 2);
  const redirect =
    path[0] === "services" && typeof path[1] === "string" && getAtPath(tree, service) === undefined;
  const matches = tree.variants.flatMap((entry, index) => {
    const config = getAtPath(entry, ["config"]);
    if (getAtPath(config, redirect ? service : key) === undefined) return [];
    const prefix = `variants[${index}].config`;
    return [{ index, selector: `${prefix}${key.startsWith("[") ? "" : "."}${key}` }];
  });
  const [match] = matches;
  if (redirect && match) {
    if (matches.length > 1) {
      const selectors = matches.map(({ selector }) => `\`${selector}\``).join(", ");
      return Result.fail(
        new LandofileWriteValidationError({
          file,
          path: key,
          message: `Several variants define ${path[1]}. Choose one of ${selectors}.`,
          remediation: `Set one selector explicitly: ${selectors}.`,
          issues: matches.map(({ index, selector }) => ({
            ...validationIssue(
              ["variants", index, "config", ...service],
              `This variant defines ${path[1]}.`,
              `Set \`${selector}\`.`,
            ),
            reason: "ambiguous-selector",
            displayPath: selector,
          })),
        }),
      );
    }
    const { selector } = match;
    warnings.push({
      code: "LANDO_CONFIG_VARIANT_TARGET",
      context: { path: key, selector },
      message: `Only one variant defines ${path[1]}. The edit targets \`${selector}\`.`,
    });
    return Result.succeed({ key: selector, warnings });
  }
  for (const { selector } of matches)
    warnings.push({
      code: "LANDO_CONFIG_VARIANT_OVERRIDE",
      context: { path: key, selector },
      message: `\`${selector}\` overrides \`${key}\` when that variant applies.`,
    });
  return Result.succeed({ key, warnings });
};
