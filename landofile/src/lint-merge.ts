import { canonicalJson } from "@lando/sdk/digest";
import { ConfigLintRule, type ConfigLintViolation } from "@lando/sdk/schema";

export const mergeLintFindings = (
  findings: ReadonlyArray<ConfigLintViolation>,
): ReadonlyArray<ConfigLintViolation> => {
  const merged = new Map<string, ConfigLintViolation>();
  for (const { scopes, displayPath, ...finding } of findings) {
    const key = canonicalJson(finding);
    const previous = merged.get(key);
    const combined = new Set([...(previous?.scopes ?? []), ...(scopes ?? [])]);
    const authored = previous?.displayPath ?? displayPath;
    merged.set(key, {
      ...finding,
      ...(authored === undefined ? {} : { displayPath: authored }),
      ...(previous?.scopes === undefined && scopes === undefined
        ? {}
        : { scopes: (["fragment", "effective"] as const).filter((scope) => combined.has(scope)) }),
    });
  }
  return [...merged.values()];
};

// Loading's refusals of an authored value; lint reworded the fragment decode's copy to match.
const isValueRefusal = ({ rule, reason }: ConfigLintViolation) =>
  rule === ConfigLintRule.LandofileLoad &&
  (reason === ConfigLintRule.UnsupportedExpression || reason === ConfigLintRule.UnsupportedSecretReference);

/**
 * Merges lint findings. A fragment copy of a value refusal that matches no effective finding at its
 * source comes from a source composition relocates, so the effective finding stands alone.
 */
export const mergeLoadFindings = (
  violations: ReadonlyArray<ConfigLintViolation>,
): ReadonlyArray<ConfigLintViolation> => {
  const refused = new Set(
    violations.flatMap((violation) =>
      isValueRefusal(violation) && violation.source !== undefined && violation.scopes?.includes("effective")
        ? [canonicalJson(violation.source)]
        : [],
    ),
  );
  return mergeLintFindings(violations).filter(
    (violation) =>
      !isValueRefusal(violation) ||
      violation.scopes?.includes("effective") !== false ||
      violation.source === undefined ||
      !refused.has(canonicalJson(violation.source)),
  );
};
