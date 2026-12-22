import { dirname } from "node:path";
import { definesService, inspectReplacementSources } from "@lando/landofile/service";
import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { isPlainRecord } from "@lando/sdk/landofile";
import { type LandoCommandWarning, type ValidationIssuePath, validationIssue } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { scopedLandofileRuntimeInputs } from "../services/landofile-live.ts";
import { getAtPath } from "./dot-path.ts";

/** Target the authored file on this write attempt, independent of today's conditions. */
export const variantTarget = Effect.fnUntraced(function* (
  tree: Record<string, unknown>,
  path: ValidationIssuePath,
  { key, file, source }: { readonly key: string; readonly file: string; readonly source: string },
) {
  const warnings: LandoCommandWarning[] = [];
  if (!Array.isArray(tree.variants) || path[0] === "variants") return { key, warnings };
  const service = path.slice(0, 2);
  const defines = (config: unknown) => definesService(getAtPath(config, service));
  const variants = tree.variants.map((entry, index) => {
    const config = getAtPath(entry, ["config"]);
    const prefix = `variants[${index}].config`;
    return { config, index, selector: `${prefix}${key.startsWith("[") ? "" : "."}${key}` };
  });
  const matches =
    path[0] === "services" && typeof path[1] === "string" && !defines(tree)
      ? variants.filter(({ config }) => defines(config))
      : [];
  let redirect = false;
  if (matches.length) {
    const inspection = yield* Effect.result(
      inspectReplacementSources(
        { appRoot: dirname(file), targetFile: file, content: source },
        yield* scopedLandofileRuntimeInputs,
      ),
    );
    // Incomplete ownership evidence is not permission to redirect an edit.
    redirect =
      Result.isSuccess(inspection) &&
      inspection.success.complete &&
      !inspection.success.documents.some(({ file: owner, document }) => {
        if (owner === file) return false;
        if (defines(document)) return true;
        return (
          isPlainRecord(document) &&
          Array.isArray(document.variants) &&
          document.variants.some((entry) => defines(getAtPath(entry, ["config"])))
        );
      });
  }
  const match = redirect ? matches[0] : undefined;
  if (match) {
    if (matches.length > 1) {
      const selectors = matches.map(({ selector }) => `\`${selector}\``).join(", ");
      return yield* new LandofileWriteValidationError({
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
      });
    }
    const { selector } = match;
    warnings.push({
      code: "LANDO_CONFIG_VARIANT_TARGET",
      context: { path: key, selector },
      message: `Only one variant defines ${path[1]}. The edit targets \`${selector}\`.`,
    });
  }
  for (const { selector, config } of variants) {
    if (selector === match?.selector || getAtPath(config, key) === undefined) continue;
    warnings.push({
      code: "LANDO_CONFIG_VARIANT_OVERRIDE",
      context: { path: key, selector },
      message: `\`${selector}\` overrides \`${key}\` when that variant applies.`,
    });
  }
  return { key: match?.selector ?? key, warnings };
});
