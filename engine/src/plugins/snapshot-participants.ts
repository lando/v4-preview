import { AppCheckpointConflictError } from "@lando/sdk/errors";
import type { SnapshotParticipant } from "@lando/sdk/plugins";
import { Effect, Option, Predicate, Result } from "effect";
import { bundledPluginModules } from "../composition.ts";
import { type LoadedPluginContribution, PluginContributionGraph } from "./contribution-graph.ts";
import { snapshotParticipantLoaders } from "./module-set.ts";
import { systemPluginsFromModules } from "./plugin-discovery.ts";

const conflict = (message: string, remediation: string, cause?: unknown) =>
  new AppCheckpointConflictError({ reason: "snapshot-participant", message, remediation, cause });

const loadersOf = ({ entry, module }: LoadedPluginContribution): unknown => {
  const direct = entry?.snapshotParticipants ?? module?.snapshotParticipants;
  if (direct !== undefined) return direct;
  return module !== undefined && "plugin" in module && Predicate.isObject(module.plugin)
    ? module.plugin.snapshotParticipants
    : undefined;
};

const methods = [
  "stores",
  "prepareCapture",
  "withCaptureLocks",
  "validate",
  "withRestoreLocks",
  "restore",
  "validateSeedSource",
  "seed",
] as const satisfies readonly (keyof SnapshotParticipant)[];

const isParticipant = (value: unknown): value is SnapshotParticipant =>
  Predicate.isObject(value) && methods.every((key) => Predicate.isFunction(value[key]));

export const loadSnapshotParticipant = Effect.fn("AppCheckpoint.loadParticipant")(function* () {
  const graph = yield* Effect.serviceOption(PluginContributionGraph);
  const plugins = Option.isSome(graph)
    ? graph.value.plugins
    : systemPluginsFromModules(bundledPluginModules());
  const candidates: { readonly name: string; readonly load: () => Promise<unknown> }[] = [];
  for (const plugin of plugins.toSorted((a, b) => a.manifest.name.localeCompare(b.manifest.name))) {
    const { manifest } = plugin;
    if (manifest.enabled === false) continue;
    const loaders = snapshotParticipantLoaders(manifest, loadersOf(plugin));
    if (Result.isFailure(loaders)) {
      const cause = plugin.loadFailure ?? loaders.failure;
      return yield* conflict(cause.message, cause.remediation, cause);
    }
    for (const [id, load] of loaders.success ?? []) {
      candidates.push({ name: `${manifest.name}:${id}`, load });
    }
  }
  const [candidate] = candidates;
  if (candidate === undefined)
    return yield* conflict(
      "No database snapshot participant is enabled.",
      "Enable a plugin that contributes a database snapshot participant before capturing or restoring databases.",
    );
  if (candidates.length > 1)
    return yield* conflict(
      `Multiple database snapshot participants are enabled: ${candidates
        .map(({ name }) => name)
        .sort()
        .join(", ")}.`,
      "Enable only one database snapshot participant.",
    );
  const remediation = `Repair or replace the plugin providing ${candidate.name}.`;
  const participant = yield* Effect.tryPromise({
    try: () => candidate.load(),
    catch: (cause) => conflict(`Could not load snapshot participant ${candidate.name}.`, remediation, cause),
  });
  if (!isParticipant(participant))
    return yield* conflict(`Snapshot participant ${candidate.name} is incomplete.`, remediation);
  return participant;
});
