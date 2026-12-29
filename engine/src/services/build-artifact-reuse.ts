import type { AppPlanBase, ServicePlan } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { buildStepFor, serviceWithResolvedDigest } from "./build-artifact-cache.ts";
import { serviceWithArtifact } from "./build-artifact-runner.ts";
import type { PlannedServices } from "./build-artifact-sharing.ts";
import { type OperationBuild, operationBuildKey } from "./operation-images.ts";
import { knownSourceArtifact } from "./source-artifact.ts";

/**
 * The images of `targets` when this operation has already built every one of them, nothing they are
 * built from has changed since, and they are all still there. Only reads, and never asks a registry.
 */
export const reuseOperationBuilds = Effect.fnUntraced(
  function* (input: {
    readonly provider: RuntimeProviderShape;
    readonly plan: AppPlanBase;
    readonly targets: PlannedServices;
    readonly refresh: boolean;
    readonly built: ReadonlyMap<string, OperationBuild>;
  }) {
    const { provider, plan, targets, refresh, built } = input;
    const reused: Array<OperationBuild & { readonly service: ServicePlan }> = [];
    for (const target of Object.values(targets)) {
      const earlier = built.get(operationBuildKey(plan, target));
      if (earlier === undefined) return undefined;
      const { source, artifact } = earlier;
      if (source !== (yield* knownSourceArtifact(provider, target, refresh))) return undefined;
      const { buildKey, contextDigest } = yield* buildStepFor(
        provider,
        serviceWithResolvedDigest(target, source),
        plan,
      );
      if (buildKey !== earlier.buildKey) return undefined;
      if (artifact.origin === "build" && (yield* provider.findArtifact({ ref: artifact.ref })) === undefined)
        return undefined;
      // The plan can have gained start overlays since, so only the image comes from the earlier build.
      reused.push({ ...earlier, service: serviceWithArtifact(target, artifact, contextDigest) });
    }
    return reused;
  },
  // The build itself reads the same things and reports the failure.
  Effect.orElseSucceed(() => undefined),
);
