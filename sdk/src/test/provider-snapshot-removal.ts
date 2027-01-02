import { Effect, Result, Schema } from "effect";
import { VolumeOperationError } from "../errors/index.ts";
import { VolumeSnapshotInspection, type VolumeSnapshotRef } from "../schema/index.ts";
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
  // Only a capture bound to storage can establish absence there. An optional
  // inspector appearing later cannot supply the missing recording identity.
  if (snapshot.engine && provider.inspectVolumeSnapshot) {
    const observed = yield* Effect.result(provider.inspectVolumeSnapshot(snapshot));
    yield* requireContract(
      Result.isSuccess(observed) &&
        Schema.is(VolumeSnapshotInspection)(observed.success) &&
        observed.success.status === state &&
        observed.success.engine.fingerprint === snapshot.engine.fingerprint,
      `inspectVolumeSnapshot confirms the snapshot is ${state} on its recording engine`,
      provider.id,
    );
    const foreign = yield* Effect.result(provider.inspectVolumeSnapshot({ ...snapshot, engine }));
    yield* requireContract(
      Result.isFailure(foreign),
      `inspectVolumeSnapshot refuses a different recording engine when the snapshot is ${state}`,
      provider.id,
    );
    if (state === "present") {
      // Keep the id and vary one immutable field at a time. Changing a final
      // hex digit also leaves a SHA-256 reference syntactically valid.
      const digest = snapshot.digest.slice(0, -1) + (snapshot.digest.endsWith("0") ? "1" : "0");
      for (const [field, ref] of [
        ["digest", { ...snapshot, digest }],
        ["size", { ...snapshot, sizeBytes: snapshot.sizeBytes + 1 }],
      ] as const) {
        const stale = yield* Effect.result(provider.inspectVolumeSnapshot(ref));
        yield* requireContract(
          Result.isFailure(stale),
          `inspectVolumeSnapshot refuses a different ${field} at the same snapshot id`,
          provider.id,
        );
      }
    }
  }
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
