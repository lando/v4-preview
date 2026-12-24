import { parseLandofileValueEither } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import { unsupportedSecretReference } from "@lando/sdk/landofile/execution-sites";
import type { ParsedPendingSite } from "@lando/sdk/schema";
import { Result } from "effect";
import { templateSource } from "./expression-source.ts";
import { siteExpression } from "./invocation-sites.ts";

/** The first secret `value` carries, on its own or inside text an expression built. */
export const secretReferenceIn = (value: unknown): string | undefined => {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const reference = secretReferenceIn(entry);
      if (reference !== undefined) return reference;
    }
    return undefined;
  }
  if (!isPlainRecord(value)) return undefined;
  if (value._tag === "SecretRef") return typeof value.reference === "string" ? value.reference : undefined;
  if (value._tag === "BoundText" && Array.isArray(value.parts))
    return value.parts.find((part) => isPlainRecord(part) && typeof part.reference === "string")?.reference;
  return secretReferenceIn(Object.values(value));
};

/**
 * Where a secret read by an expression at `site` can go instead. `segment` names the interpolation
 * that read it; without one, the advice quotes the expression only when the site has a single one.
 */
export const secretExpressionAdvice = (
  site: ParsedPendingSite,
  reference: string,
  segment?: number,
): string => {
  const authored = siteExpression(site);
  // A compiled site's template reads captured values, so the advice quotes the authored text.
  const template = parseLandofileValueEither(authored, { filePath: "<advice>" });
  const segments = Result.isSuccess(template) ? template.success.segments : [];
  const candidates = (segment === undefined ? segments : segments.slice(segment, segment + 1)).filter(
    ({ kind }) => kind === "InterpolationSegment",
  );
  return unsupportedSecretReference({
    path: site.source.path,
    references: [reference],
    value: authored,
    expression:
      candidates.length === 1
        ? templateSource({ whole: true, segments: candidates })
        : "the {{ ... }} expression that reads it",
  }).suggestion;
};
