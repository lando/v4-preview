import { LandofileNotFoundError } from "@lando/sdk/errors";
import { LandofileService, StateStore } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { compileLandofileFile } from "./file-compile.ts";
import {
  LandofileLayersOmittedError,
  presentLandofileLayers,
  representativeLandofileLayer,
} from "./layers.ts";
import { type LandofileLoadContext, ensureConsistentRoot } from "./load-context.ts";
import { compileLandofileRoot, mergeLandofileRootLayers } from "./merge-validate.ts";
import { discoverForOperation, discoveryCwd } from "./operation-discovery.ts";
import type { LandofileLoadScope } from "./pipeline/materialize.ts";
import type { LandofileRuntimeInputs } from "./ports.ts";

export { LandofileService } from "@lando/sdk/services";
export { finishLoadStage } from "./load-failures.ts";
export type { LandofileFinalizeOverrides } from "./pipeline/finalize-overrides.ts";
export { acquireLandofileReplacement, prepareLandofileReplacement } from "./prepared-replacement.ts";
export { validateLandofileReplacement } from "./replacement.ts";
export {
  acquireLandofileRootLayers,
  composeLandofileRootLayers,
  inspectReplacementRecipe,
  inspectReplacementSources,
  prepareLandofileRootLayers,
} from "./root-compile.ts";
export { prepareLandofileSource, resolveLandofileSourceExpressions } from "./source.ts";
export { definesService } from "./variants.ts";

export const findDiscoveredLandofilePath = Effect.fn("Landofile.findDiscoveredPath")(function* (
  cwd?: string,
  selection?: Parameters<typeof presentLandofileLayers>[1],
) {
  const result = yield* discoverForOperation(cwd);
  if (result.kind === "found") {
    const layer = representativeLandofileLayer(yield* presentLandofileLayers(result.directory, selection));
    if (layer !== undefined) return { filePath: layer.filePath, appRoot: result.directory };
    if (selection?.omitLocalOverrides) return yield* new LandofileLayersOmittedError(result.directory);
  }
  let reason: string;
  let remediation = `Run \`lando init\` in ${result.cwd} to create an app.`;
  switch (result.kind === "stopped" ? result.reason : "missing") {
    case "marker":
      reason = `.lando.stop at ${result.directory}`;
      remediation = `Run \`lando init\` in ${result.cwd}, or move/remove the .lando.stop at ${result.directory} to search above it.`;
      break;
    case "bound":
      reason = "the fixed bound of 64 parent levels";
      break;
    case "root":
      reason = "the filesystem root";
      break;
    case "excluded":
      reason = `the excluded Lando global app or scratch tree at ${result.directory}`;
      break;
    case "missing":
      reason = "the discovered Landofile being removed";
      break;
  }
  return yield* Effect.fail(
    new LandofileNotFoundError({
      message: `No .lando.yml or .lando.ts found. Searched from ${result.cwd} through ${result.directory}; stopped at ${reason}.`,
      cwd: result.cwd,
      remediation,
    }),
  );
});

export const loadLandofileFile = Effect.fn("Landofile.loadFile")(function* (
  filePath: string,
  context?: LandofileLoadContext,
  inputs?: LandofileRuntimeInputs,
  scope?: LandofileLoadScope,
) {
  const { landofile } = yield* compileLandofileFile(filePath, context, inputs, scope);
  return landofile;
});

export const loadLandofileLayers = Effect.fn("Landofile.loadLayers")(mergeLandofileRootLayers);

const makeDiscoverLandofile = Effect.fn("LandofileService.discover")(function* (
  inputs: LandofileRuntimeInputs,
) {
  const cwd = yield* discoveryCwd();
  yield* ensureConsistentRoot(cwd, inputs);
  const discovered = yield* findDiscoveredLandofilePath();
  if (discovered.appRoot !== cwd) yield* ensureConsistentRoot(discovered.appRoot, inputs);
  return yield* compileLandofileRoot(discovered.appRoot, discovered.filePath, { inputs });
});

export { assertReadableRoot, ensureConsistentRoot, withConsistentRootRead } from "./load-context.ts";
export {
  compileSelectedLandofileRoot,
  projectSelectedLandofileRootName,
  selectLandofileRoot,
} from "./selected-root.ts";

export const layer = (inputs: LandofileRuntimeInputs) =>
  Layer.effect(
    LandofileService,
    Effect.gen(function* () {
      const stateStore = yield* StateStore;
      return LandofileService.of({
        discover: makeDiscoverLandofile({ ...inputs, stateStore }),
      });
    }),
  );
