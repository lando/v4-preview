import { engineEndpointDisplay } from "@lando/sdk/engine-placement";
import type {
  AppPlanBase,
  AppliedAppPlan,
  EngineIdentity,
  LandoCommandWarning,
  ServicePlan,
  VolumeCreationFact,
  VolumeMountPlan,
} from "@lando/sdk/schema";
import {
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  BuildPrepareJob,
  DEPENDENCY_ENVIRONMENT_EXTENSION_KEY,
  DependencyEnvironmentJob,
  planAppIdentity,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import { catalogDatabaseDataMount } from "../operations/database-convergence/target.ts";
import { isDependencyEnvironmentStore } from "../planner/dependency-environments.ts";

export const RECREATED_DATA_VOLUME_CODE = "LANDO_DATA_VOLUME_RECREATED";

type VolumeContext = Extract<LandoCommandWarning, { code: typeof RECREATED_DATA_VOLUME_CODE }>["context"];

export type RecreatedVolumeBaseline = AppPlanBase & Pick<AppliedAppPlan, "engineIdentity">;

export interface RecreatedVolumeInput {
  readonly facts: readonly VolumeCreationFact[];
  readonly baseline: RecreatedVolumeBaseline;
  /** The identity the apply ran against; a different fingerprint means a different engine. */
  readonly engine?: EngineIdentity | undefined;
}

const mountingService = (
  baseline: RecreatedVolumeBaseline,
  volume: string,
): { readonly service: ServicePlan; readonly mount: VolumeMountPlan } | undefined => {
  for (const service of Object.values(baseline.services)) {
    for (const mount of service.mounts) {
      if (mount.type !== "volume" || mount.store !== volume) continue;
      // The job's own mount is managed too, not just its consumers' mounts.
      if (Schema.is(DependencyEnvironmentJob)(service.extensions[DEPENDENCY_ENVIRONMENT_EXTENSION_KEY]))
        continue;
      // A prepare job mounts its service's volumes; the service answers for them.
      if (Schema.is(BuildPrepareJob)(service.extensions[BUILD_PREPARE_JOB_EXTENSION_KEY])) continue;
      if (isDependencyEnvironmentStore(baseline, service, mount)) continue;
      return { service, mount };
    }
  }
  return undefined;
};

const remediation = (database: ServicePlan | undefined, replacedEngine: string | undefined): string => {
  if (database === undefined)
    return "Re-import its data if you still have it; Lando cannot recover a removed volume's previous contents.";
  if (replacedEngine !== undefined)
    return `\`lando db:restore\` cannot load a snapshot into a recreated volume, and a snapshot stored in the previous engine is unavailable from this one. Re-import an export with \`lando db:import <file> --service ${database.name}\`.`;
  return `\`lando db:restore\` cannot load a snapshot into a recreated volume. If \`lando db:snapshots --service ${database.name}\` lists a snapshot taken on this database version and image, run \`lando db:seed --snapshot <id> --service ${database.name}\` before anything writes to the new database. Otherwise re-import an export with \`lando db:import <file> --service ${database.name}\`.`;
};

/**
 * Warns about each data volume the baseline recorded that apply created again. A cache or
 * dependency-environment store is managed state, and an adopted volume produces no creation fact,
 * so neither can claim the user's data was lost.
 */
export const recreatedVolumeWarnings = (input: RecreatedVolumeInput): readonly LandoCommandWarning[] => {
  const root = planAppIdentity(input.baseline).appRoot;
  const recorded = input.baseline.engineIdentity;
  const replacedEngine =
    recorded !== undefined && input.engine !== undefined && recorded.fingerprint !== input.engine.fingerprint
      ? recorded
      : undefined;
  const warnings: LandoCommandWarning[] = [];
  for (const fact of input.facts) {
    if (fact.ownerRoot !== root) continue;
    const store = input.baseline.stores.find(({ name, kind }) => name === fact.nativeName && kind === "data");
    if (store === undefined) continue;
    const mounted = mountingService(input.baseline, store.name);
    if (mounted === undefined) continue;
    const database = Object.values(input.baseline.services).find(
      (service) => catalogDatabaseDataMount(service)?.store === store.name,
    );
    const recordedEngine =
      replacedEngine === undefined ? undefined : engineEndpointDisplay(replacedEngine.endpoint);
    warnings.push({
      code: RECREATED_DATA_VOLUME_CODE,
      message: `The ${mounted.service.name} data volume ${store.name} was recreated without its previous contents.${
        recordedEngine !== undefined
          ? ` The engine now answering at ${recordedEngine} is not the one this app last ran on there; resetting or reinstalling an engine removes its volumes.`
          : ""
      }`,
      remediation: remediation(database, recordedEngine),
      context: {
        app: input.baseline.id,
        service: mounted.service.name,
        volume: store.name,
        target: mounted.mount.target,
        engineReplaced: recordedEngine === undefined ? "false" : "true",
        ...(recordedEngine === undefined ? {} : ({ recordedEngine } satisfies Partial<VolumeContext>)),
      },
    });
  }
  return warnings;
};
