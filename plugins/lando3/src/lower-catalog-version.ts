import type { ConfigTranslateDiagnostic } from "@lando/sdk/schema";
import { type CatalogResolution, isVersionChange } from "./catalog.ts";
import type { ServiceLoweringContext } from "./lowering-contract.ts";
import { needsReviewServiceKey, rewrittenServiceKey, unsupportedVersion } from "./service-diagnostics.ts";

const versionChoice = (id: string, supported: readonly string[]): string =>
  supported.length === 0
    ? `${id} publishes no versions; use its bare type or add an image.`
    : `Choose a supported ${id} version: ${supported.join(", ")}.`;

export const catalogVersionDiagnostics = (
  resolution: CatalogResolution,
  ctx: ServiceLoweringContext,
  {
    supported,
    inheritedType,
  }: {
    readonly supported: readonly string[];
    readonly inheritedType: string | undefined;
  },
): readonly ConfigTranslateDiagnostic[] => {
  const relative = ["type"];
  switch (resolution._tag) {
    case "unknown-type":
      return [];
    case "unsupported-version":
      if (inheritedType !== undefined)
        return [
          needsReviewServiceKey({
            ctx,
            relative: [],
            message: `The established ${inheritedType} service version is not in the conversion catalog. Kept the inherited type and converted the settings that do not require its version.`,
            remediation: "Review this overlay against the established service before starting the app.",
          }),
        ];
      return [unsupportedVersion({ ctx, relative, ...resolution, type: resolution.id })];
    case "resolved": {
      const { id, version, v4Type, narrowedFrom, lando3Default } = resolution;
      if (narrowedFrom !== undefined && version !== undefined)
        return [
          needsReviewServiceKey({
            ctx,
            relative,
            message: `Lando 4 ships ${id} ${version}, so ${id}:${narrowedFrom} became ${v4Type}, which tracks the newest ${version}.x release.`,
            remediation: `Check that the app works on ${id} ${version}.x; keep it on Lando 3 if it needs exactly ${narrowedFrom}.`,
          }),
        ];
      // A type that publishes no versions has one image in each release; there is nothing to compare.
      // One note for the whole app names the versions that changed (recipe-versions.ts).
      if (lando3Default === undefined || version === undefined || isVersionChange(resolution)) return [];
      if (version === lando3Default)
        return [
          rewrittenServiceKey({
            ctx,
            relative,
            message: `No ${id} version was set, so Lando 3 used ${id} ${lando3Default}; pinned ${v4Type} to keep it.`,
            remediation: "Change the version on purpose if the app should move to a newer release.",
          }),
        ];
      return [
        needsReviewServiceKey({
          ctx,
          relative,
          message: `No ${id} version was set, so Lando 3 used ${id} ${lando3Default}. Lando 4 ships ${id} ${version}, so this converted to ${v4Type}, which tracks the newest ${version}.x release.`,
          remediation: `${versionChoice(id, supported)} Pin the one that matches the app and its data, or keep the app on Lando 3.`,
        }),
      ];
    }
    default:
      return resolution satisfies never;
  }
};
