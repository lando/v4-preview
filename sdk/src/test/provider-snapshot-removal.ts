import { Effect, Result } from "effect";
import { VolumeOperationError } from "../errors/index.ts";
import type { VolumeSnapshotRef } from "../schema/index.ts";
import type { RuntimeProviderShape } from "../services/index.ts";
import { TEST_PROVIDER_ID, requireContract } from "./_shared.ts";

export const checkSnapshotRemovalEngines = Effect.fnUntraced(function* (
  provider: RuntimeProviderShape,
  snapshot: VolumeSnapshotRef,
  state: "present" | "absent",
) {
  const engine = {
    fingerprint: `${snapshot.engine?.fingerprint ?? "contract"}-other`,
    endpoint: snapshot.engine?.endpoint ?? "/contract/other.sock",
  };
  for (const [constraint, ref, options] of [
    ["approval", snapshot, { startRuntime: false, expectedEngine: engine }],
    ["recording", { ...snapshot, engine }, undefined],
    ["approval and recording", { ...snapshot, engine }, { startRuntime: false, expectedEngine: engine }],
  ] as const) {
    const removal = yield* Effect.result(provider.removeVolumeSnapshot(ref, options));
    yield* requireContract(
      Result.isFailure(removal),
      `removeVolumeSnapshot refuses a different engine for ${constraint} when the snapshot is ${state}`,
      removal,
    );
  }
});

export const makeTestSnapshotRemoval =
  (snapshots: Pick<Map<string, unknown>, "delete">): RuntimeProviderShape["removeVolumeSnapshot"] =>
  (snapshot, options) =>
    Effect.suspend(() => {
      if (snapshot.engine !== undefined || options?.expectedEngine !== undefined) {
        return Effect.fail(
          new VolumeOperationError({
            providerId: TEST_PROVIDER_ID,
            operation: "removeVolumeSnapshot",
            message: "The in-memory provider cannot verify a snapshot engine.",
            remediation: "Use the provider connected to the original engine to remove this snapshot.",
          }),
        );
      }
      snapshots.delete(snapshot.id);
      return Effect.void;
    });
