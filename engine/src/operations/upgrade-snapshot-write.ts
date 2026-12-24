import { type DataVersionRead, prepareSnapshotHelper } from "@lando/container-runtime/data-version-records";
import { volumeUsers } from "@lando/container-runtime/ephemeral-data-helpers";
import {
  type ProveQuietVolumeInput,
  type QuietVolumeObservation,
  proveQuietVolume,
} from "@lando/container-runtime/quiet-volume";
import { mapFailures } from "@lando/sdk/command-result";
import { ServiceRestorePointError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type ServiceName,
  type ServicePlan,
  type SnapshotHandle,
  type SnapshotId,
  type VolumeLocator,
  type VolumeMountPlan,
  planAppIdentity,
} from "@lando/sdk/schema";
import { type DataMover, RuntimeProvider, type StateStoreShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { type ReturningServices, readSettledVersion } from "../lifecycle/interrupted-restores.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { type DataVersionVerdict, judgeDataVersion } from "./data-version-judgment.ts";
import type { DataUpgrade } from "./data-version-types.ts";
import { refuseDataVersion, warnDatabaseVersionUnverified } from "./upgrade-restore-remediation.ts";

export type UndoCapture = Effect.Effect<string | undefined, ServiceRestorePointError>;

/** What one activation shares across the services it may save. */
export interface CaptureContext {
  readonly plan: AppPlanBase;
  readonly desiredPlan: AppPlanBase;
  readonly provider: PreparedRuntimeProvider;
  readonly stateStore: StateStoreShape;
  readonly returning: ReturningServices;
  /** Absent when this activation only checks versions. */
  readonly mover: DataMover["Service"] | undefined;
  readonly undos: UndoCapture[];
  readonly handles: Map<ServiceName, SnapshotHandle>;
  readonly discarded: Set<SnapshotId>;
  readonly warnedUnverified: Set<ServiceName>;
}

/** The final decision for one service, from the data on disk at capture time. */
export type CaptureDecision =
  | { readonly kind: "no-upgrade" }
  | {
      readonly kind: "upgrade";
      readonly upgrade: DataUpgrade;
      readonly verified: boolean;
      readonly write: (
        mover: DataMover["Service"],
      ) => Effect.Effect<SnapshotHandle, ServiceRestorePointError>;
    };

/** Another volume took the admitted one's place. Fatal even when no copy was requested. */
export class VolumeReplacedError extends ServiceRestorePointError {}

export const RUNTIME_STATE_REMEDIATION =
  "Check that the container runtime is healthy and retry, or pass `--no-snapshot` only if you have another backup.";

export const STORAGE_REMEDIATION =
  "Inspect the service's database volume mount and provider state, then retry, or pass `--no-snapshot` only if you have another backup.";

const errorFields = (
  app: string,
  { service, label, from, to }: DataUpgrade,
  reason: string,
  remediation: string,
) => ({
  app,
  service,
  dataVersion: { label, from, to },
  message: `Could not save a restore point for ${service}: ${reason}`,
  remediation,
});

export const captureError = (
  app: string,
  upgrade: DataUpgrade,
  reason: string,
  remediation = RUNTIME_STATE_REMEDIATION,
  cause?: unknown,
) =>
  new ServiceRestorePointError({
    ...errorFields(app, upgrade, reason, remediation),
    ...(cause === undefined ? {} : { cause }),
  });

const OBSERVATION_FAILED = {
  volume: "the coordinated database volume could not be inspected.",
  container: "the database container state could not be verified.",
  holders: "active holders of the database volume could not be inspected.",
};

export const quietVolumeError = (
  app: string,
  upgrade: DataUpgrade,
  failure: Exclude<QuietVolumeObservation, { readonly kind: "quiet" }>,
): ServiceRestorePointError => {
  const { service, store } = upgrade;
  const fail = (reason: string, remediation?: string, cause?: unknown) =>
    captureError(app, upgrade, reason, remediation, cause);
  if (failure.kind === "absent")
    return fail(
      "the database volume is no longer present.",
      `Find out what removed volume \`${store}\`. To start with an empty database, run \`lando start\`.`,
    );
  switch (failure.reason) {
    case "unproven-volume":
      return fail(
        `the coordinated database volume could not be proven: ${failure.detail}.`,
        `Inspect volume \`${store}\` with your container runtime and confirm it belongs to this app, then retry, or pass \`--no-snapshot\` only if you have another backup.`,
      );
    case "binding-mismatch":
      return fail(
        "the mounted database volume is not the locked physical volume.",
        `Inspect the volume mounted by ${service} with your container runtime, then retry, or pass \`--no-snapshot\` only if you have another backup.`,
      );
    case "generation-changed":
      return new VolumeReplacedError(
        errorFields(
          app,
          upgrade,
          "another volume replaced the database volume while Lando was preparing the change.",
          `Check that volume \`${store}\` holds the data you expect, then run \`lando start\`.`,
        ),
      );
    case "container-present":
      return fail(
        `a container for ${service} is present (${failure.status}).`,
        "Run `lando destroy --keep-data` to remove the app's containers and keep its data, then run `lando start`.",
      );
    case "container-changed":
      return fail(
        `the database container is no longer the same stopped container (${failure.status}).`,
        `Run \`lando stop --service ${service}\`, then retry.`,
      );
    case "volume-held": {
      const { names, using } = volumeUsers(failure.holders);
      return fail(
        `${using}.`,
        `Stop ${names}, then retry, or pass \`--no-snapshot\` only if you have another backup.`,
      );
    }
    case "observation-failed":
      return fail(OBSERVATION_FAILED[failure.step], undefined, failure.cause);
    case "capability-missing":
      return fail("the provider could not prove the coordinated database storage.");
    default:
      return failure satisfies never;
  }
};

/** The locked physical volume, which must still be the generation admission read. */
export const lockedBinding = (app: string, upgrade: DataUpgrade, locked: VolumeLocator) => {
  const { admittedGeneration } = upgrade;
  const { coordinationKey, nativeName, identity } = locked;
  return admittedGeneration !== undefined &&
    identity !== undefined &&
    identity.generation !== admittedGeneration
    ? Effect.fail(
        quietVolumeError(app, upgrade, {
          kind: "refused",
          reason: "generation-changed",
          expected: admittedGeneration,
          observed: identity.generation,
        }),
      )
    : Effect.succeed({ coordinationKey, nativeName, generation: admittedGeneration ?? identity?.generation });
};

export const acquireCaptureHelper = (
  { plan, provider }: Pick<CaptureContext, "plan" | "provider">,
  upgrade: DataUpgrade,
) =>
  prepareSnapshotHelper(provider).pipe(
    mapFailures((cause) =>
      captureError(
        plan.name,
        upgrade,
        "the snapshot helper image could not be acquired.",
        "Check network access to the container registry and retry, or pass `--no-snapshot` only if you have another backup.",
        cause,
      ),
    ),
  );

/** Prove the quiet volume, read it, and decide. `write` proves it once more right before the copy. */
export const decideCapture = Effect.fnUntraced(function* (
  context: CaptureContext,
  input: Pick<ProveQuietVolumeInput, "expected" | "occupant" | "store" | "adoptionReceipts"> & {
    readonly upgrade: DataUpgrade;
    readonly volumePlan: AppPlanBase;
    readonly service: ServicePlan & { readonly dataVersion: NonNullable<ServicePlan["dataVersion"]> };
    readonly mount: VolumeMountPlan;
    readonly metadata: { readonly family: string } & (
      | { readonly capture: "offline-volume" }
      | { readonly imageIdentity: string }
    );
    readonly onRead?: (read: DataVersionRead) => void;
  },
) {
  const { plan, desiredPlan, provider, stateStore, returning, handles, warnedUnverified } = context;
  const { upgrade, volumePlan, service, mount } = input;
  const app = plan.name;
  const quiet = yield* proveQuietVolume({
    ...input,
    provider,
    plan: volumePlan,
    service: service.name,
    purpose: "read",
  });
  if (quiet.kind !== "quiet") return yield* quietVolumeError(app, upgrade, quiet);
  const recheck = Effect.gen(function* () {
    const observed = yield* quiet.recheck;
    if (observed.kind !== "quiet") return yield* quietVolumeError(app, upgrade, observed);
  });
  const read = yield* readSettledVersion(
    { provider, stateStore, returning, plans: [desiredPlan, volumePlan] },
    {
      plan: volumePlan,
      mount,
      contract: service.dataVersion,
      ref: quiet.ref,
      coordinationKey: quiet.identity.coordinationKey,
    },
  );
  input.onRead?.(read);
  yield* recheck;
  const generation = quiet.identity.generation;
  const { series } = service.dataVersion;
  const verdict: DataVersionVerdict =
    series === undefined
      ? { kind: "unverified", reason: "this service type records no version in its data" }
      : judgeDataVersion({ read, evidence: "record", appliedSeries: upgrade.from, series });
  if (verdict.kind === "current") return { kind: "no-upgrade" } satisfies CaptureDecision;
  if (verdict.kind === "refuse")
    return yield* refuseDataVersion({
      desired: plan,
      appliedPlan: upgrade.appliedPlan,
      service,
      mount,
      providerId: provider.id,
      finding: verdict.finding,
      generation,
      containerState: input.occupant.kind === "none" ? "absent" : "stopped",
    });
  if ("reason" in verdict)
    yield* warnDatabaseVersionUnverified(service.name, verdict.reason, warnedUnverified);
  const verified = verdict.kind === "upgrade" && verdict.source === "record";
  const decided: DataUpgrade = verified ? { ...upgrade, from: verdict.from } : upgrade;
  const { repoGroupKey } = planAppIdentity(volumePlan);
  return {
    kind: "upgrade",
    upgrade: decided,
    verified,
    write: Effect.fnUntraced(function* (mover) {
      yield* recheck;
      return yield* Effect.scoped(
        mover.snapshot(
          quiet.ref,
          {
            ...(repoGroupKey === undefined ? {} : { repoGroupKey }),
            metadata: {
              ...input.metadata,
              service: service.name,
              volumeInstanceId: generation,
              recoveryReason: "upgrade",
              dataVersion: {
                label: decided.label,
                series: decided.from,
                source: verified ? "record" : "applied-plan",
              },
            },
          },
          (handle) => {
            handles.set(service.name, handle);
          },
        ),
      ).pipe(
        Effect.provideService(RuntimeProvider, provider),
        mapFailures((cause) =>
          captureError(
            app,
            decided,
            "the snapshot could not be written.",
            "Check free disk space and the database volume, then retry. Pass `--no-snapshot` only if you have another backup.",
            cause,
          ),
        ),
      );
    }),
  } satisfies CaptureDecision;
});
