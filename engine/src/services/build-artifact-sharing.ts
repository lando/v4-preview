import { ServiceName, type ServicePlan, clonedServiceParent } from "@lando/sdk/schema";
import { buildPrepareJobConsumer } from "../planner/build-prepare.ts";
import { derivedServiceSource } from "../planner/derived-source.ts";
import { serviceWithArtifact } from "./build-artifact-runner.ts";
import { sameArtifactBuild } from "./build-key.ts";

export type PlannedServices = Readonly<Record<string, ServicePlan>>;

/** The service whose artifact build `service` shares: its own inputs would build the same image. */
export const sharedBuildSource = (service: ServicePlan, app: PlannedServices): string | undefined => {
  const parentName = clonedServiceParent(service);
  const parent = parentName === undefined ? undefined : app[parentName];
  // The app's own copy of the service is compared, because a selected one can carry start overlays.
  if (parent === undefined || !sameArtifactBuild(app[service.name] ?? service, parent))
    return derivedServiceSource(service);
  return derivedServiceSource(parent) ?? parent.name;
};

export const artifactBuildTargets = (selected: PlannedServices, app: PlannedServices) => {
  const targets = new Map<string, ServicePlan>();
  for (const service of Object.values(selected)) {
    if (buildPrepareJobConsumer(service) !== undefined) continue;
    const source = sharedBuildSource(service, app);
    if (source === undefined) {
      targets.set(service.name, service);
    } else if (!Object.hasOwn(selected, source) && !targets.has(source)) {
      // A selection without the source carries the finalized image inputs. Build under the
      // source's name for the provider, build key and receipt, never for apply.
      const { provenance: _provenance, ...inputs } = service;
      targets.set(source, { ...inputs, name: ServiceName.make(source) });
    }
  }
  return Object.fromEntries(targets);
};

/** Only the artifact crosses from a build target to a worker, companion, or prepare job. */
export const withSharedArtifacts = (
  selected: PlannedServices,
  app: PlannedServices,
  realized: ReadonlyMap<string, ServicePlan>,
): Record<string, ServicePlan> =>
  Object.fromEntries(
    Object.entries(selected).map(([name, service]) => {
      const own = realized.get(name);
      if (own !== undefined) return [name, own];
      const source = buildPrepareJobConsumer(service) ?? sharedBuildSource(service, app);
      const artifact = source === undefined ? undefined : realized.get(source)?.artifact;
      if (artifact?.kind !== "ref") return [name, service];
      return [
        name,
        serviceWithArtifact(service, {
          providerId: service.provider,
          ref: artifact.ref,
          ...(artifact.digest === undefined ? {} : { digest: artifact.digest }),
          ...(artifact.origin === undefined ? {} : { origin: artifact.origin }),
        }),
      ];
    }),
  );
