import { Effect } from "effect";
import { coordinatedVolume } from "../lifecycle/volume-coordination.ts";
import { planAdoptionReceipts } from "../lifecycle/volume-location.ts";
import { movedDataNotice } from "./data-migration.ts";
import type { OfflineVolumeDataUpgrade } from "./data-version-types.ts";
import { databaseVolumeMount } from "./database-convergence/target.ts";
import {
  type CaptureContext,
  STORAGE_RETRY,
  acquireCaptureHelper,
  captureError,
  decideCapture,
  lockedBinding,
} from "./upgrade-snapshot-write.ts";

export const decideOfflineVolumeCapture = Effect.fn("AppActivation.decideOfflineVolumeCapture")(function* (
  context: CaptureContext,
  upgrade: OfflineVolumeDataUpgrade,
) {
  const { plan, desiredPlan, provider, undos, handles } = context;
  const volumePlan = upgrade.appliedPlan ?? plan;
  const service = desiredPlan.services[upgrade.service];
  const family = service?.connection?.family;
  const mount = service === undefined ? undefined : databaseVolumeMount(desiredPlan, service);
  const store = volumePlan.stores.find(({ name }) => name === upgrade.store);
  const locked = yield* coordinatedVolume(volumePlan, upgrade.store);
  if (
    family === undefined ||
    service?.dataVersion === undefined ||
    mount?.target !== upgrade.target ||
    mount.store !== upgrade.store ||
    store === undefined ||
    locked === undefined
  )
    return yield* captureError(plan.name, upgrade, {
      problem: "the provider could not prove the coordinated database storage.",
      retry: STORAGE_RETRY,
    });
  const expected = yield* lockedBinding(plan.name, upgrade, locked);
  yield* acquireCaptureHelper(context, upgrade);
  undos.push(
    Effect.sync(() => {
      const handle = handles.get(upgrade.service);
      const phase = context.phases.get(upgrade.service);
      if (phase !== undefined) return movedDataNotice(upgrade, phase, handle?.id);
      return handle === undefined
        ? undefined
        : `Kept restore point ${handle.id} for ${upgrade.service}: no original database container exists to confirm the data is unchanged.`;
    }),
  );
  return yield* decideCapture(context, {
    upgrade,
    volumePlan,
    service: { ...service, dataVersion: service.dataVersion },
    mount,
    store,
    expected,
    occupant: { kind: "none" },
    adoptionReceipts: (locator) => planAdoptionReceipts(volumePlan, store, locator, provider.id),
    metadata: { capture: "offline-volume", family },
  });
});
