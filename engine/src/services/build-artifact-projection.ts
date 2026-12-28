import type { AppPlanBase, ServiceName, ServicePlan } from "@lando/sdk/schema";
import type { StateStore } from "@lando/sdk/services";
import { type Context, DateTime, Effect, Option } from "effect";
import { buildPrepareJobConsumer } from "../planner/build-prepare.ts";
import {
  buildStepFor,
  cachedArtifact,
  serviceWithResolvedDigest,
  sourceIdentityMatches,
} from "./build-artifact-cache.ts";
import { artifactBuildName } from "./build-artifact-name.ts";
import {
  type ArtifactBuildResult,
  findArtifactBuildResult,
  openArtifactBuildResults,
} from "./build-artifact-results.ts";
import {
  type RealizedArtifact,
  dispatchesArtifactBuild,
  serviceWithArtifact,
} from "./build-artifact-runner.ts";
import {
  type PlannedServices,
  artifactBuildTargets,
  sharedBuildSource,
  withSharedArtifacts,
} from "./build-artifact-sharing.ts";
import { BuildOwner } from "./build-owner.ts";
import { type ImageLookupProvider, localSourceArtifact } from "./source-artifact.ts";

interface ProjectionInput<P extends AppPlanBase = AppPlanBase> {
  readonly provider: ImageLookupProvider;
  readonly plan: P;
  /** The whole app, so a generated service still finds the image it shares. */
  readonly app: PlannedServices;
  readonly stateStore: Context.Service.Shape<typeof StateStore>;
  readonly storeKey: string;
}

interface ProjectedArtifact {
  readonly artifact: RealizedArtifact;
  /** Lando builds this image again. Its name is known, its digest is not. */
  readonly builds: boolean;
}

const projectArtifact = Effect.fnUntraced(function* (
  { provider, plan, stateStore, storeKey }: ProjectionInput,
  results: ReadonlyArray<ArtifactBuildResult>,
  service: ServicePlan,
) {
  const local = yield* localSourceArtifact(provider, service, stateStore);
  if (local === undefined) return undefined;
  const { source } = local;
  const resolved = serviceWithResolvedDigest(service, source);
  const { buildKey } = yield* buildStepFor(provider, resolved, plan);
  const entry = findArtifactBuildResult(
    results,
    {
      owner: BuildOwner.fromPlan(plan).key,
      providerId: String(provider.id),
      service: service.name,
      buildKey,
    },
    yield* DateTime.now,
  );
  if (
    entry !== undefined &&
    service.pullPolicy !== "build" &&
    sourceIdentityMatches(entry, service, source)
  ) {
    const reuses = { artifact: cachedArtifact(service, entry), builds: false } satisfies ProjectedArtifact;
    if (entry.artifactOrigin !== "build") return reuses;
    if ((yield* provider.findArtifact({ ref: entry.artifactRef })) !== undefined) return reuses;
  }
  if (dispatchesArtifactBuild(resolved))
    return {
      artifact: {
        providerId: plan.provider,
        ref: artifactBuildName(storeKey, provider.id, service.name, buildKey),
        origin: "build",
      },
      builds: true,
    } satisfies ProjectedArtifact;
  const planned = resolved.artifact;
  if (planned?.kind !== "ref") return undefined;
  return {
    artifact: {
      ...(source ?? { providerId: plan.provider, ref: planned.ref }),
      ...(planned.digest === undefined ? {} : { digest: planned.digest }),
    },
    builds: false,
  } satisfies ProjectedArtifact;
});

/**
 * What a build without `refresh` would do for the named services, without pulling, building, or
 * writing a build result. A failed read leaves the image unsettled.
 */
export const projectArtifacts = Effect.fnUntraced(function* <P extends AppPlanBase>(
  input: ProjectionInput<P>,
  names: ReadonlySet<ServiceName>,
) {
  const { plan, app, stateStore } = input;
  const sourceOf = (service: ServicePlan) =>
    buildPrepareJobConsumer(service) ?? sharedBuildSource(service, app) ?? service.name;
  const wanted = new Set(
    Object.values(plan.services).flatMap((service) => (names.has(service.name) ? [sourceOf(service)] : [])),
  );
  const results = yield* openArtifactBuildResults(stateStore, "observe").pipe(
    Effect.flatMap((bucket) => bucket.get),
    Effect.map((index) => index?.results ?? []),
    Effect.orElseSucceed((): ReadonlyArray<ArtifactBuildResult> => []),
  );
  const realized = new Map<string, ServicePlan>();
  const builds: ServicePlan[] = [];
  for (const target of Object.values(artifactBuildTargets(plan.services, app))) {
    if (!wanted.has(target.name)) continue;
    const projected = Option.getOrUndefined(yield* Effect.option(projectArtifact(input, results, target)));
    if (projected === undefined) continue;
    realized.set(target.name, serviceWithArtifact(target, projected.artifact));
    if (projected.builds) builds.push(target);
  }
  const rebuilt = new Set<string>(builds.map(({ name }) => name));
  return {
    plan: { ...plan, services: withSharedArtifacts(plan.services, app, realized) },
    /** Services whose image a build can still change. */
    unsettled: new Set(
      Object.values(plan.services).flatMap((service) =>
        realized.has(sourceOf(service)) && !rebuilt.has(sourceOf(service)) ? [] : [service.name],
      ),
    ),
    builds,
    /** Build targets that would use an image Lando already has. */
    reused: new Set([...realized.keys()].filter((name) => !rebuilt.has(name))),
  };
});
