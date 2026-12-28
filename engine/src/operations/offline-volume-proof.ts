import { provePlannedVolume } from "@lando/container-runtime/planned-volume-proof";
import {
  matchesServiceContainer,
  observeBoundContainerVolume,
  observeWithinLimit,
} from "@lando/container-runtime/quiet-volume";
import { type AppPlanBase, type VolumeLocator, isIdleRunStatus } from "@lando/sdk/schema";
import { Effect, Option } from "effect";
import { planAdoptionReceipts } from "../lifecycle/volume-location.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import type { OfflineDataVersionCheck } from "./data-version-types.ts";
import { proveOwnedVolume } from "./storage-reset.ts";

export type ReproveResult = "matched" | "absent" | "changed";

export type OfflineVolumeProof =
  | { readonly kind: "absent" }
  | { readonly kind: "unproven"; readonly containerState: "stopped" | "absent"; readonly reason: string }
  | {
      readonly kind: "proven";
      readonly containerState: "stopped" | "absent";
      readonly generation: string;
      readonly reprove: Effect.Effect<ReproveResult>;
    };

export const proveAbsentContainerVolume = Effect.fnUntraced(function* (
  volumePlan: AppPlanBase,
  check: OfflineDataVersionCheck,
  expected: VolumeLocator,
  provider: PreparedRuntimeProvider,
): Effect.fn.Return<OfflineVolumeProof> {
  const storePlan = volumePlan.stores.find((entry) => entry.name === check.store);
  if (storePlan === undefined)
    return { kind: "unproven", containerState: "absent", reason: "the database store is not in the plan" };
  const receipts =
    expected.presence === "present" && expected.identity?.origin === "created"
      ? yield* planAdoptionReceipts(volumePlan, storePlan, expected, provider.id).pipe(
          Effect.catch(() => Effect.succeed([])),
        )
      : [];
  const proof = provePlannedVolume({
    plan: volumePlan,
    store: storePlan,
    expected,
    locator: expected,
    receipts,
  });
  switch (proof.kind) {
    case "absent":
      return { kind: "absent" };
    case "unproven":
      return { kind: "unproven", containerState: "absent", reason: proof.detail };
    case "present": {
      const generation = proof.identity.generation;
      const reprove = proveOwnedVolume({ plan: volumePlan, store: storePlan, provider }).pipe(
        Effect.match({
          onFailure: (): ReproveResult => "changed",
          onSuccess: (next): ReproveResult =>
            next.kind === "absent"
              ? "absent"
              : next.kind === "present" && next.identity.generation === generation
                ? "matched"
                : "changed",
        }),
      );
      return { kind: "proven", containerState: "absent", generation, reprove };
    }
    default:
      return proof satisfies never;
  }
});

export const proveStoppedContainerVolume = Effect.fnUntraced(function* (
  appliedPlan: AppPlanBase,
  check: OfflineDataVersionCheck,
  expected: VolumeLocator,
  provider: PreparedRuntimeProvider,
): Effect.fn.Return<OfflineVolumeProof> {
  const runtimeOption = yield* observeWithinLimit(
    provider.inspect({ app: appliedPlan.id, service: check.service, plan: appliedPlan }),
    { providerId: provider.id, what: "the database container" },
  ).pipe(Effect.option);
  if (Option.isNone(runtimeOption))
    return {
      kind: "unproven",
      containerState: "stopped",
      reason: "the applied database container could not be observed",
    };
  const runtime = runtimeOption.value;
  if (runtime.status === "absent")
    return yield* proveAbsentContainerVolume(appliedPlan, check, expected, provider);
  if (
    !matchesServiceContainer(appliedPlan, provider.id, check.service, runtime) ||
    !isIdleRunStatus(runtime.status) ||
    runtime.containerId === undefined
  )
    return {
      kind: "unproven",
      containerState: "stopped",
      reason: "the applied database container, image, or run state could not be proven",
    };
  if (provider.observeBoundVolume === undefined || expected.identity === undefined)
    return {
      kind: "unproven",
      containerState: "stopped",
      reason: "the provider could not prove the coordinated database storage",
    };
  const observe = observeBoundContainerVolume({
    provider,
    plan: appliedPlan,
    service: check.service,
    containerId: runtime.containerId,
    target: check.target,
    expected: {
      coordinationKey: expected.coordinationKey,
      nativeName: expected.nativeName,
      generation: expected.identity.generation,
    },
  });
  const bound = yield* observe;
  if (bound.kind !== "matched")
    return {
      kind: "unproven",
      containerState: "stopped",
      reason:
        bound.reason === "observation-failed"
          ? "the container runtime did not say which volume the database container mounts"
          : "the mounted database volume is not the locked physical volume",
    };
  const generation = bound.identity.generation;
  return {
    kind: "proven",
    containerState: "stopped",
    generation,
    reprove: observe.pipe(
      Effect.map(
        (next): ReproveResult =>
          next.kind === "matched" && next.identity.generation === generation ? "matched" : "changed",
      ),
    ),
  };
});
