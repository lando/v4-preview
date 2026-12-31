import type { StartAppOptions } from "@lando/sdk/app";
import { StateStore } from "@lando/sdk/services";
import { Effect } from "effect";
import { StartAfterStop } from "../lifecycle/interrupted-restores.ts";
import { withLaunchVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { prepareProvider } from "../providers/prepared.ts";
import type { AdmittedApp } from "./app-activation.ts";
import { getRelaunchImages } from "./relaunch-images.ts";
import type { SelectedRelaunchOperation } from "./selected-relaunch.ts";
import { mergeRemovedServices } from "./start-convergence.ts";
import type { StartManagedScope } from "./start-file-sync.ts";
import { rotateChangedFileSync } from "./start-file-sync-rotation.ts";
import { markStartMutation } from "./start-incomplete-notice.ts";
import { launchAdmittedApp, preflightStartAppDrain } from "./start-internal.ts";
import { haltAppRuntime } from "./stop.ts";

/**
 * The whole-app cycle restart and rebuild share: get every image while the app runs, halt the
 * admitted app, then launch it again.
 *
 * The halt stops containers and keeps them along with applied state, so admission still holds.
 * The relaunch repeats only what the halt and its event steps can change: the runtime may have
 * gone away, file sync may need rotation, a volume may have changed owner, the local CA may have
 * changed, a step may have written what an image is built from, and the halt recorded a drain. The
 * relaunch's whole-app convergence removes services the Landofile no longer defines.
 */
export const haltAndRelaunchApp = Effect.fn("AppOperation.haltAndRelaunch")(function* (
  admitted: AdmittedApp,
  options: StartAppOptions,
  managed: StartManagedScope | undefined,
  operation: SelectedRelaunchOperation,
) {
  const { target } = admitted;
  const plan = target.plan;
  const stateStore = yield* StateStore;

  const prepared = yield* admitted.beforeStop;
  yield* admitted.acquireImages;
  const unsettled = yield* getRelaunchImages(admitted, prepared, operation);
  const { result: halted } = yield* haltAppRuntime(
    target,
    admitted.recheckFileSync.pipe(
      Effect.andThen(admitted.prepareUpgrade),
      Effect.andThen(markStartMutation(plan)),
    ),
  );
  yield* managed?.onStopped ?? Effect.void;

  const provider = yield* prepareProvider(admitted.provider);
  yield* rotateChangedFileSync(target, provider);
  const result = yield* withLaunchVolumeCoordination({
    plan,
    provider,
    stateStore,
    body: Effect.fnUntraced(function* () {
      const preparedTargets = yield* preflightStartAppDrain(target);
      return yield* launchAdmittedApp(admitted, options, managed, {
        ...(operation === "rebuild"
          ? { buildOptions: { refresh: true }, forceAppBuild: true }
          : { announceApplyOutcome: true }),
        checkSecrets: unsettled,
        ...(preparedTargets === undefined ? {} : { preparedTargets }),
      });
    }),
  }).pipe(
    Effect.provideService(StartAfterStop, halted.servicesStopped.length > 0 ? "lando start" : undefined),
  );
  return {
    ...result,
    servicesRemoved: mergeRemovedServices(admitted.removedByResume, result.servicesRemoved),
  };
});
