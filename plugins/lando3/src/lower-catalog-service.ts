import { serviceCursor } from "./claims.ts";
import { lowerBuilderOptions } from "./lower-builder-options.ts";
import { lowerCatalogCommon } from "./lower-catalog-common.ts";
import { lowerHealthcheck } from "./lower-healthcheck.ts";
import { lowerListenPort } from "./lower-listen-port.ts";
import { lowerPhpOptions } from "./lower-php.ts";
import { lowerTypeOptions } from "./lower-type-options.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  emptyPatch,
  hasPlainObjectPrototype,
  isInheritedServiceOverlay,
  mergePatches,
} from "./lowering-contract.ts";
import { missingImage, needsReviewServiceKey } from "./service-diagnostics.ts";

/** Lando 4 takes an image of the app's own on `type: mysql` without a version, unlike on other databases. */
const ownMysqlImage = (
  { type }: Record<string, unknown>,
  { id }: { readonly id: string },
  overrides: LoweringPatch,
  { inherited }: ServiceLoweringContext,
): LoweringPatch =>
  id === "mysql" &&
  (type !== undefined || overrides.patch.image !== undefined) &&
  typeof (overrides.patch.image ?? inherited?.image) === "string"
    ? { patch: { type: "mysql" }, diagnostics: [] }
    : emptyPatch;

export const lowerCatalogService = (
  service: Record<string, unknown>,
  ctx: ServiceLoweringContext,
  { hooks, overrides }: { readonly hooks: LoweringPatch; readonly overrides: LoweringPatch },
): LoweringPatch => {
  const common = lowerCatalogCommon(service, ctx);
  const { resolution } = common;
  const shared = [
    lowerHealthcheck(service, ctx),
    hooks,
    lowerBuilderOptions(service, { id: resolution.id, raw: false }, ctx, { earlier: common, overrides }),
  ];
  switch (resolution._tag) {
    case "resolved":
    case "unsupported-version": {
      const unavailable =
        resolution._tag === "unsupported-version" && isInheritedServiceOverlay(service, ctx);
      const versionDependent = unavailable
        ? [
            ...(resolution.id === "mysql" && typeof service.authentication === "string"
              ? ["authentication"]
              : []),
            ...(resolution.id === "php" &&
            (typeof service.composer_version === "number" ||
              (typeof service.composer_version === "string" && service.composer_version.length > 0))
              ? ["composer_version"]
              : []),
          ]
        : [];
      const cursor = serviceCursor(service, ctx);
      const options =
        versionDependent.length === 0
          ? service
          : Object.fromEntries(Object.entries(service).filter(([key]) => !versionDependent.includes(key)));
      const diagnostics = versionDependent.map((key) =>
        cursor.dropTree(
          [key],
          `Cannot translate ${key} for the unavailable inherited ${resolution.id}:${resolution.version} version.`,
          "Configure this setting for the actual service version, or choose a supported service version and retry.",
        ),
      );
      return lowerListenPort(
        mergePatches(
          common,
          ownMysqlImage(service, resolution, overrides, ctx),
          lowerTypeOptions(resolution.id, options, ctx),
          resolution.id === "php"
            ? lowerPhpOptions(options, ctx, resolution.version)
            : { patch: {}, diagnostics: [] },
          ...shared,
          { patch: {}, diagnostics },
        ),
        common.listenPort,
        ctx,
      );
    }
    case "unknown-type": {
      if (isInheritedServiceOverlay(service, ctx)) return mergePatches(common, ...shared);
      const diagnostics = common.diagnostics.filter(
        ({ keyPath }) => !(keyPath.length === ctx.keyPath.length + 1 && keyPath.at(-1) === "type"),
      );
      const image = hasPlainObjectPrototype(service.overrides) ? service.overrides.image : undefined;
      if (typeof image !== "string" || image.length === 0)
        return mergePatches(
          { patch: {}, blocked: true, diagnostics: [...diagnostics, missingImage({ ctx })] },
          ...shared,
        );
      diagnostics.push(
        needsReviewServiceKey({
          ctx,
          relative: ["type"],
          message:
            resolution.id === ""
              ? "This service names no type, so it became a Compose service that runs its image."
              : `Service type ${resolution.id} uses a Compose fallback with its explicit image.`,
          remediation: "Review the Compose service and its image before starting the app.",
        }),
      );
      return mergePatches({ patch: { ...common.patch, type: "compose", image }, diagnostics }, ...shared);
    }
    default:
      return resolution satisfies never;
  }
};
