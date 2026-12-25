import { LandofileFormConflictError, LandofileNotFoundError } from "@lando/sdk/errors";
import { Effect } from "effect";
import {
  type LandofileLayerPosition,
  type PresentLandofileLayer,
  landofileLayerPaths,
  observeLandofileLayerForms,
  observeLandofileLayers,
} from "./traversal-policy.ts";

export {
  LANDOFILE_LAYER_POSITIONS,
  type LandofileLayerPosition,
  type PresentLandofileLayer,
  landofileLayerPaths,
  representativeLandofileLayer,
} from "./traversal-policy.ts";

export const isLocalOverrideLayer = ({ layer }: LandofileLayerPosition): boolean =>
  layer === "local" || layer === "user";

/** Keeps the not-found wire tag while distinguishing a found root with no eligible layer. */
export class LandofileLayersOmittedError extends LandofileNotFoundError {
  constructor(root: string) {
    super({
      message: `No eligible Landofile layer found at ${root} with --no-local-overrides.`,
      cwd: root,
      remediation:
        "Retry without --no-local-overrides, or add a Landofile layer that the flag does not omit.",
    });
  }
}

/** Whether the YAML and TypeScript forms of one layer exist, as `[yaml, typescript]`. */
export const landofileLayerFormsPresent = (position: Parameters<typeof observeLandofileLayerForms>[0]) =>
  Effect.promise(() => observeLandofileLayerForms(position));

export const presentLandofileLayers = Effect.fn("Landofile.presentLayers")(function* (
  appRoot: string,
  options?: { readonly omitLocalOverrides?: boolean },
): Effect.fn.Return<readonly PresentLandofileLayer[], LandofileFormConflictError> {
  const observed = yield* Effect.promise(() =>
    observeLandofileLayers(
      landofileLayerPaths(appRoot).filter(
        (position) => !options?.omitLocalOverrides || !isLocalOverrideLayer(position),
      ),
    ),
  );
  if (observed.kind === "present") return observed.layers;
  const { layer, yamlPath, typescriptPath } = observed.position;
  return yield* Effect.fail(
    new LandofileFormConflictError({
      message: `Both ${yamlPath} and ${typescriptPath} are present for the ${layer} Landofile layer.`,
      layer,
      yamlPath,
      typescriptPath,
      remediation: `Remove either ${yamlPath} or ${typescriptPath}; each layer accepts exactly one form.`,
    }),
  );
});
