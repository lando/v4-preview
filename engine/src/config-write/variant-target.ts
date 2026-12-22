import { dirname } from "node:path";
import { definesService, inspectReplacementSources } from "@lando/landofile/service";
import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { isMergeDirective, isPlainRecord, landofilePolicyPath } from "@lando/sdk/landofile";
import { type LandoCommandWarning, type ValidationIssuePath, validationIssue } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { scopedLandofileRuntimeInputs } from "../services/landofile-live.ts";
import { getAtPath, resolveSelector } from "./dot-path.ts";

const shadowsEdit = (config: unknown, key: string) => {
  const selection = resolveSelector(config, key);
  if (selection._tag === "Malformed") return false;
  const path = selection._tag === "Resolved" ? selection.path : selection.list;
  let node = config;
  for (const segment of path) {
    if (isMergeDirective(node)) return true;
    node = getAtPath(node, [segment]);
  }
  return selection._tag === "Resolved" ? node !== undefined : isMergeDirective(node);
};

/** Undo nested maps created by a redirected set, but never remove the defining service itself. */
export const variantUnsetPath = (tree: Record<string, unknown>, path: ValidationIssuePath) => {
  let target = path;
  // Stop at services.<name>.<field>, regardless of the authored variant prefix.
  while (landofilePolicyPath(target).length > 3) {
    const parent = getAtPath(tree, target.slice(0, -1));
    const key = target.at(-1);
    if (
      typeof key !== "string" ||
      !isPlainRecord(parent) ||
      isMergeDirective(parent) ||
      !Object.hasOwn(parent, key) ||
      Object.keys(parent).length !== 1
    )
      break;
    target = target.slice(0, -1);
  }
  return target;
};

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
  const suffix = key.startsWith("[") ? key : `.${key}`;
  const variants = tree.variants.map((entry, index) => ({
    config: getAtPath(entry, ["config"]),
    index,
    selector: `variants[${index}].config${suffix}`,
  }));
  const matches =
    path[0] === "services" && typeof path[1] === "string" && !defines(tree)
      ? variants.filter(({ config }) => defines(config))
      : [];
  let [match] = matches;
  if (match !== undefined) {
    const inspection = yield* Effect.result(
      inspectReplacementSources(
        { appRoot: dirname(file), targetFile: file, content: source },
        yield* scopedLandofileRuntimeInputs,
      ),
    );
    // Incomplete ownership evidence is not permission to redirect an edit.
    if (
      Result.isFailure(inspection) ||
      !inspection.success.complete ||
      inspection.success.documents.some(
        ({ file: owner, document }) =>
          owner !== file &&
          (defines(document) ||
            (isPlainRecord(document) &&
              Array.isArray(document.variants) &&
              document.variants.some((entry) => defines(getAtPath(entry, ["config"]))))),
      )
    )
      match = undefined;
  }
  if (match !== undefined && matches.length > 1) {
    const selectors = matches.map(({ selector }) => `\`${selector}\``).join(", ");
    return yield* new LandofileWriteValidationError({
      file,
      path: key,
      message: `Several variants define service ${path[1]}.`,
      remediation: `Use one of these selectors: ${selectors}.`,
      issues: matches.map(({ index, selector }) => ({
        ...validationIssue(
          ["variants", index, "config", ...service],
          `This variant defines ${path[1]}.`,
          `Use \`${selector}\`.`,
        ),
        reason: "ambiguous-selector",
        displayPath: selector,
      })),
    });
  }
  if (match !== undefined)
    warnings.push({
      code: "LANDO_CONFIG_VARIANT_TARGET",
      context: { path: key, selector: match.selector },
      message: `Only one variant defines service ${path[1]}. Editing \`${match.selector}\`.`,
    });
  for (const { selector, config } of variants) {
    if (selector === match?.selector || !shadowsEdit(config, key)) continue;
    warnings.push({
      code: "LANDO_CONFIG_VARIANT_OVERRIDE",
      context: { path: key, selector },
      message: `\`${selector}\` overrides \`${key}\` when that variant applies, either directly or through a parent key.`,
    });
  }
  return { key: match?.selector ?? key, warnings };
});
