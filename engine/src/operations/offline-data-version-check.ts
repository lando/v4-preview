import { type DataVersionRead, prepareSnapshotHelper } from "@lando/container-runtime/data-version-records";
import type { EventError, ServiceDataVersionError, VolumeOperationError } from "@lando/sdk/errors";
import { type AppPlanBase, type ServiceName, planDataId } from "@lando/sdk/schema";
import type { EventService, StateStoreShape } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { type ReturningServices, readSettledVersion } from "../lifecycle/interrupted-restores.ts";
import { coordinatedVolume } from "../lifecycle/volume-coordination.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { judgeDataVersion } from "./data-version-judgment.ts";
import {
  type DataUpgrade,
  type OfflineDataVersionCheck,
  dataMount,
  migrationField,
  mountShadowsRecords,
} from "./data-version-types.ts";
import { proveAbsentContainerVolume, proveStoppedContainerVolume } from "./offline-volume-proof.ts";
import { refuseDataVersion, warnDatabaseVersionUnverified } from "./upgrade-restore-remediation.ts";

const resolveOneOfflineCheck = Effect.fnUntraced(function* (input: {
  readonly plan: AppPlanBase;
  readonly provider: PreparedRuntimeProvider;
  readonly stateStore: StateStoreShape;
  readonly returning: ReturningServices;
  readonly check: OfflineDataVersionCheck;
  readonly warnedUnverified: Set<ServiceName>;
  readonly noSnapshot: boolean | undefined;
}): Effect.fn.Return<
  DataUpgrade | undefined,
  EventError | ServiceDataVersionError | VolumeOperationError,
  EventService
> {
  const { plan, provider, stateStore, returning, check, warnedUnverified } = input;
  const { appliedPlan, contract, series, service, target, store } = check;
  const volumePlan = appliedPlan ?? plan;
  const expected = yield* coordinatedVolume(volumePlan, store);
  if (expected?.presence === "absent") return undefined;
  const desiredService = plan.services[service];
  const mount = desiredService === undefined ? undefined : dataMount(desiredService, target);

  const settle = Effect.fnUntraced(function* (
    read: DataVersionRead,
    containerState: "stopped" | "absent",
    generation?: string,
  ) {
    const verdict = judgeDataVersion({
      read,
      evidence: "record",
      appliedSeries: check.appliedSeries,
      series,
    });
    if (verdict.kind === "current") return undefined;
    if (verdict.kind === "refuse" && desiredService !== undefined && mount !== undefined)
      return yield* refuseDataVersion({
        desired: plan,
        appliedPlan,
        service: { ...desiredService, dataVersion: contract },
        mount,
        providerId: provider.id,
        finding: verdict.finding,
        generation,
        containerState,
      });
    if ("reason" in verdict && !check.quiet)
      yield* warnDatabaseVersionUnverified({
        service,
        reason: verdict.reason,
        savesRestorePoint: verdict.kind === "upgrade" && input.noSnapshot !== true,
        warned: warnedUnverified,
      });
    if (verdict.kind !== "upgrade") return undefined;
    const upgrade = {
      service,
      target,
      store,
      label: contract.label,
      from: verdict.from,
      to: verdict.to,
      source: verdict.source,
      ...(generation === undefined ? {} : { admittedGeneration: generation }),
      ...migrationField(series),
    };
    return containerState === "stopped" && appliedPlan !== undefined
      ? ({ ...upgrade, kind: "container", appliedPlan } satisfies DataUpgrade)
      : ({ ...upgrade, kind: "offline-volume", appliedPlan } satisfies DataUpgrade);
  });
  const unreadable = (reason: string, containerState = check.container, generation?: string) =>
    settle({ kind: "unavailable", reason }, containerState, generation);

  if (expected === undefined)
    return yield* unreadable("the database volume is not bound to the current volume coordination");
  if (desiredService === undefined || mount === undefined || mount.subpath !== undefined)
    return yield* unreadable("the database volume mount could not be verified");
  if (
    mountShadowsRecords(
      desiredService.mounts,
      mount,
      series.records.map(({ path }) => path),
    )
  )
    return yield* unreadable("a nested mount shadows a database version record");
  const proof =
    appliedPlan !== undefined && check.container === "stopped"
      ? yield* proveStoppedContainerVolume(appliedPlan, check, expected, provider)
      : yield* proveAbsentContainerVolume(volumePlan, check, expected, provider);
  switch (proof.kind) {
    case "absent":
      return undefined;
    case "unproven":
      return yield* unreadable(proof.reason, proof.containerState);
    case "proven":
      break;
    default:
      return proof satisfies never;
  }
  const { containerState, generation } = proof;
  const prepared = yield* Effect.result(prepareSnapshotHelper(provider));
  if (Result.isFailure(prepared))
    return yield* unreadable("the storage helper image could not be acquired", containerState, generation);
  const scope = volumePlan.stores.find(({ name }) => name === store)?.scope;
  const read = yield* readSettledVersion(
    { provider, stateStore, returning, plans: [plan, volumePlan] },
    {
      plan: volumePlan,
      mount,
      contract,
      ref: { app: planDataId(volumePlan), store, ...(scope === undefined ? {} : { scope }) },
      coordinationKey: expected.coordinationKey,
    },
  );
  if (read.kind === "verified" || read.kind === "floor") {
    const reproved = yield* proof.reprove;
    if (reproved === "absent") return undefined;
    if (reproved === "changed")
      return yield* unreadable(
        "the database volume changed during version verification",
        containerState,
        generation,
      );
  }
  return yield* settle(read, containerState, generation);
});

export const resolveOfflineDataVersions = Effect.fn("AppActivation.resolveOfflineDataVersions")(function* ({
  checks,
  ...shared
}: Omit<Parameters<typeof resolveOneOfflineCheck>[0], "check"> & {
  readonly checks: readonly OfflineDataVersionCheck[];
}): Effect.fn.Return<
  readonly DataUpgrade[],
  EventError | ServiceDataVersionError | VolumeOperationError,
  EventService
> {
  const resolved: DataUpgrade[] = [];
  for (const check of checks) {
    const upgrade = yield* resolveOneOfflineCheck({ ...shared, check });
    if (upgrade !== undefined) resolved.push(upgrade);
  }
  return resolved;
});
