import { pluginCommandCandidates } from "@lando/engine/plugins/contribution-graph";
import {
  loadInstalledPluginImplementation,
  loadInstalledPluginManifest,
} from "@lando/engine/plugins/installed-plugin-loader";
import { Effect, Semaphore } from "effect";
import { loadPluginSpec } from "./event-command-target";
import { recordPluginCommandInputs } from "./plugin-command-inputs-store";

/** The child process side of `refreshPluginCommandInputs`: load every command of one package. */
export const runPluginCommandInputsWorker = async (
  packageRoot: string | undefined,
  cacheRoot: string | undefined,
): Promise<void> => {
  if (packageRoot === undefined || cacheRoot === undefined) return;
  const manifest = await loadInstalledPluginManifest(packageRoot);
  const {
    value: module,
    implementation,
    stable,
  } = await loadInstalledPluginImplementation(packageRoot, manifest);
  if (!stable) return;
  const candidates = pluginCommandCandidates([
    { source: "user", manifest, ...(module === undefined ? {} : { module }) },
  ]);
  if (candidates._tag === "Failure") return;
  // Commands load together and are stored as each one settles, so one that hangs loses only itself.
  const writes = Semaphore.makeUnsafe(1);
  await Effect.runPromise(
    Effect.forEach(
      candidates.success,
      ({ id, pluginName, load, descriptor }) =>
        loadPluginSpec(id, pluginName, load, descriptor).pipe(
          Effect.flatMap((spec) =>
            writes.withPermits(1)(
              recordPluginCommandInputs({ cacheRoot, implementation, commandId: id, spec }),
            ),
          ),
          Effect.ignore,
        ),
      { concurrency: "unbounded", discard: true },
    ),
  );
};
