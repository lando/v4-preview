import { isValidImageReference } from "@lando/sdk/schema";
import { serviceCursor } from "./claims.ts";
import { mergeMixedComposeDependencies } from "./compose-dependencies.ts";
import { lowerBuilderOptions } from "./lower-builder-options.ts";
import { lowerCatalogCommon } from "./lower-catalog-common.ts";
import { lowerHealthcheck } from "./lower-healthcheck.ts";
import {
  type LoweringPatch,
  type ServiceLoweringContext,
  type V4Wire,
  hasPlainObjectPrototype,
  mergePatches,
} from "./lowering-contract.ts";
import { rewrittenMeUser } from "./service-diagnostics.ts";

export const lowerRawService = (
  service: V4Wire,
  ctx: ServiceLoweringContext,
  { nested, overrides }: { readonly nested: LoweringPatch; readonly overrides: LoweringPatch },
): LoweringPatch => {
  const cursor = serviceCursor(service, ctx);
  const { config: _config, meUser: _meUser, ...commonFields } = service;
  const common = lowerCatalogCommon(commonFields, { ...ctx, cursor });
  const diagnostics: LoweringPatch["diagnostics"][number][] = [];
  const patch: Record<string, unknown> = { type: "compose" };
  const image = cursor.peek(["image"]);
  if (image !== undefined) {
    const nestedArtifact = [service.services, service.overrides].some(
      (value) => hasPlainObjectPrototype(value) && (value.image != null || value.build != null),
    );
    if (nestedArtifact) {
      diagnostics.push(
        cursor.dropTree(
          ["image"],
          "Lando 3 ignored this top-level image on API 3 services; the nested image or build takes precedence.",
          "Keep the image or build from services or overrides in the converted service.",
        ),
      );
    } else if (typeof image === "string" && isValidImageReference(image)) {
      patch.image = image;
      diagnostics.push(
        cursor.reviewTree(
          ["image"],
          "Lando 3 read this image spelling only with api: 4; API 3 read image under services or overrides. Conversion used the top-level image because no nested image or build was set.",
          "Confirm the converted Compose service uses the image you intended.",
        ),
      );
    } else {
      diagnostics.push(
        cursor.rejectTree(
          ["image"],
          "This top-level API 3 image is not a valid literal image reference.",
          "Supply a literal image under services.image or an explicit Compose build.",
        ),
      );
      return { patch, diagnostics, blocked: true };
    }
  }
  if (typeof service.meUser === "string") {
    cursor.take(["meUser"]);
    patch.user = service.meUser;
    diagnostics.push(rewrittenMeUser({ ctx }));
  }
  cursor.take(["config"]);
  for (const key of Object.keys(hasPlainObjectPrototype(service.config) ? service.config : {})) {
    diagnostics.push(
      cursor.rejectTree(
        ["config", key],
        "Raw inline file contents have no Lando 4 target.",
        "Create the file yourself and configure an explicit mount; conversion does not read referenced files.",
      ),
    );
  }
  // Compose reads a null named volume or network as one with default settings.
  const topLevel = Object.fromEntries(
    ["volumes", "networks"].flatMap((key) => {
      const entries = cursor.mapTo([key]);
      return hasPlainObjectPrototype(entries)
        ? [[key, Object.fromEntries(Object.entries(entries).map(([name, config]) => [name, config ?? {}]))]]
        : [];
    }),
  );
  const earlier = mergePatches(common, nested, lowerHealthcheck(service, { ...ctx, cursor }), {
    patch,
    topLevel,
    diagnostics,
    claims: cursor.claims,
  });
  const type = { id: String(service.type ?? ctx.inherited?.type), raw: true };
  const dependencies = mergeMixedComposeDependencies(nested.patch.depends_on, overrides.patch.depends_on);
  return mergePatches(
    earlier,
    lowerBuilderOptions(service, type, ctx, {
      earlier,
      overrides:
        dependencies === undefined
          ? overrides
          : { ...overrides, patch: { ...overrides.patch, depends_on: dependencies } },
    }),
  );
};
