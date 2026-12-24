import { pluginCommandCandidates } from "@lando/engine/plugins/contribution-graph";
import {
  loadInstalledPluginImplementation,
  loadInstalledPluginManifest,
} from "@lando/engine/plugins/installed-plugin-loader";
import { type Cause, Effect, Queue, Stream } from "effect";
import { type ResolvedPluginCommandSpec, loadPluginSpec } from "./event-command-target";
import { recordPluginCommandInputs } from "./plugin-command-inputs-store";

const recordPackage = async (packageRoot: string, cacheRoot: string): Promise<void> => {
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
  // Commands load together. Each write stores all that have settled, so one that hangs loses only
  // itself, and a package with many commands needs few writes.
  await Effect.runPromise(
    Effect.gen(function* () {
      const settled = yield* Queue.unbounded<readonly [string, ResolvedPluginCommandSpec], Cause.Done>();
      yield* Effect.forEach(
        candidates.success,
        ({ id, pluginName, load, descriptor }) =>
          loadPluginSpec(id, pluginName, load, descriptor).pipe(
            Effect.flatMap((spec) => Queue.offer(settled, [id, spec] as const)),
            Effect.ignore,
          ),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.ensuring(Queue.end(settled)), Effect.forkChild);
      yield* Stream.fromQueue(settled).pipe(
        Stream.runForEachArray((specs) => recordPluginCommandInputs({ cacheRoot, implementation, specs })),
      );
    }),
  );
};

/**
 * The child process side of `refreshPluginCommandInputs`: load every command of one package. The
 * plugin gets 5 seconds from here, so a slow machine's own start does not count against it.
 */
export const runPluginCommandInputsWorker = async (
  packageRoot: string | undefined,
  cacheRoot: string | undefined,
): Promise<void> => {
  if (packageRoot === undefined || cacheRoot === undefined) return;
  await Promise.race([recordPackage(packageRoot, cacheRoot), Bun.sleep(5000)]);
};
