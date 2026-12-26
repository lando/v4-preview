import { encodeExpressionLiteral } from "@lando/sdk/expressions";
import { isLegacyTagged } from "@lando/sdk/landofile";
import { type ConfigTranslateDiagnostic, ConfigTranslateSourceId } from "@lando/sdk/schema";
import type { Lando3Path, LegacyOccurrence } from "./contract.ts";
import { lowerLegacyTag } from "./legacy-tags.ts";
import { spanOf } from "./service-diagnostics.ts";

/** Where document-level lowerers look up source spans and record diagnostics. */
export interface DocumentLoweringContext {
  readonly fallbackSourceId: string;
  readonly occurrenceAt: (path: Lando3Path) => LegacyOccurrence | undefined;
}

/** Whether a setting is one Lando 3 added itself, located at the recipe that did. No file wrote it. */
export const isLando3Default = (occurrence: LegacyOccurrence | undefined): boolean =>
  occurrence?.keyPath[0] === "recipe";

/** `a`, `a and b`, or `a, b, and c`. */
export const list = (items: readonly string[], word = "and"): string =>
  items.length < 3
    ? items.join(` ${word} `)
    : `${items.slice(0, -1).join(", ")}, ${word} ${items.at(-1) ?? ""}`;

export type Report = (
  kind: ConfigTranslateDiagnostic["kind"],
  keyPath: Lando3Path,
  message: string,
  remediation: string,
) => void;

export const makeReport =
  (ctx: DocumentLoweringContext, diagnostics: ConfigTranslateDiagnostic[]): Report =>
  (kind, keyPath, message, remediation) => {
    const occurrence = ctx.occurrenceAt(keyPath);
    diagnostics.push({
      kind,
      sourceId: occurrence?.sourceId ?? ConfigTranslateSourceId.make(ctx.fallbackSourceId),
      keyPath: [...(occurrence?.keyPath ?? keyPath)],
      ...spanOf(occurrence),
      message,
      remediation,
    });
  };

/**
 * A plain string becomes Lando 4 literal text; a `!load`/`!import` tag becomes
 * a load() expression. Returns undefined when the value is not text at all,
 * and null when it is text Lando 4 cannot hold (already reported).
 */
export const lowerText = (value: unknown, keyPath: Lando3Path, report: Report): string | null | undefined => {
  if (typeof value === "string") return encodeExpressionLiteral(value);
  if (!isLegacyTagged(value)) return undefined;
  const lowered = lowerLegacyTag(value);
  switch (lowered._tag) {
    case "expression":
      report(
        "rewritten",
        keyPath,
        lowered.message,
        "Keep the referenced file next to the Landofile; conversion does not read or copy it.",
      );
      return lowered.source;
    case "unsupported":
      report("unsupported", keyPath, lowered.message, lowered.remediation);
      return null;
    default:
      return lowered satisfies never;
  }
};
