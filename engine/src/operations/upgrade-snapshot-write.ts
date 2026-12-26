import { type DataVersionRead, prepareSnapshotHelper } from "@lando/container-runtime/data-version-records";
import { volumeUsers } from "@lando/container-runtime/ephemeral-data-helpers";
import {
  type ProveQuietVolumeInput,
  type QuietVolumeObservation,
  proveQuietVolume,
} from "@lando/container-runtime/quiet-volume";
import { mapFailures } from "@lando/sdk/command-result";
import { type ServiceDataMigrationError, ServiceRestorePointError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type ServiceName,
  type ServicePlan,
  type SnapshotHandle,
  type SnapshotId,
  type VolumeIdentity,
  type VolumeLocator,
  type VolumeMountPlan,
  planAppIdentity,
} from "@lando/sdk/schema";
import { type DataMover, RuntimeProvider, type StateStoreShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { type ReturningServices, readSettledVersion } from "../lifecycle/interrupted-restores.ts";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { type MigrationProblem, migrationError } from "./data-migration-error.ts";
import { type DataVersionVerdict, judgeDataVersion } from "./data-version-judgment.ts";
import type { DataUpgrade } from "./data-version-types.ts";
import { refuseDataVersion, warnDatabaseVersionUnverified } from "./upgrade-restore-remediation.ts";

export type UndoCapture = Effect.Effect<
  string | undefined,
  ServiceRestorePointError | ServiceDataMigrationError
>;

/** What one activation shares across the services it may save. */
export interface CaptureContext {
  readonly plan: AppPlanBase;
  readonly desiredPlan: AppPlanBase;
  readonly provider: PreparedRuntimeProvider;
  readonly stateStore: StateStoreShape;
  readonly returning: ReturningServices;
  /** Absent when this activation only checks versions. */
  readonly mover: DataMover["Service"] | undefined;
  /** Keeps the first undo of a service: only its first capture saw the original run. */
  readonly addUndo: (service: ServiceName, undo: UndoCapture) => void;
  readonly handles: Map<ServiceName, SnapshotHandle>;
  readonly discarded: Set<SnapshotId>;
  readonly warnedUnverified: Set<ServiceName>;
  /** Volumes proven to belong to their service, for a step that runs once its container is gone. */
  readonly proven: Map<ServiceName, VolumeIdentity>;
  /** How far each data move got once its replacement may have begun. */
  readonly moves: Map<ServiceName, { readonly phase: "committing" | "moved"; readonly upgrade: DataUpgrade }>;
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
      ) => Effect.Effect<SnapshotHandle, ServiceRestorePointError | ServiceDataMigrationError>;
    };

/** Another volume took the admitted one's place. Fatal even when no copy was requested. */
export class VolumeReplacedError extends ServiceRestorePointError {}

/** The advice for storage Lando cannot prove, without its full stop. */
export const STORAGE_RETRY = "Inspect the service's database volume mount and provider state, then retry";

const errorFields = (app: string, { service, label, from, to }: DataUpgrade, problem: string) => ({
  app,
  service,
  dataVersion: { label, from, to },
  message: `Could not save a restore point for ${service}: ${problem}`,
});

type CaptureFailure = {
  readonly problem: string;
  /** The code a data move reports. */
  readonly reason?: MigrationProblem;
  readonly cause?: unknown;
} & (
  | { readonly remediation: string }
  /** What to do before another try. Skipping the copy is the other way out, but never out of a move. */
  | { readonly retry?: string }
);

const withSkipAdvice = (retry: string) =>
  `${retry}, or pass \`--no-snapshot\` only if you have another backup.`;

/**
 * Why the database could not be proven safe to change. `--no-snapshot` skips the copy of an upgrade the
 * new server does itself, but not the proof that moving the data needs.
 */
export const captureError = (
  app: string,
  upgrade: DataUpgrade,
  failure: CaptureFailure,
): ServiceRestorePointError | ServiceDataMigrationError => {
  const { problem, reason = "storage-unproven", cause } = failure;
  const advice = (finish: (retry: string) => string) =>
    "remediation" in failure
      ? failure.remediation
      : finish(failure.retry ?? "Check that the container runtime is healthy and retry");
  if (upgrade.migration !== undefined)
    return migrationError(app, upgrade, {
      problem,
      reason,
      cause,
      remediation: advice((retry) => `${retry}.`),
    });
  return new ServiceRestorePointError({
    ...errorFields(app, upgrade, problem),
    remediation: advice(withSkipAdvice),
    ...(cause === undefined ? {} : { cause }),
  });
};

const OBSERVATION_FAILED = {
  volume: "the coordinated database volume could not be inspected.",
  container: "the database container state could not be verified.",
  holders: "active holders of the database volume could not be inspected.",
};

export const quietVolumeError = (
  app: string,
  upgrade: DataUpgrade,
  failure: Exclude<QuietVolumeObservation, { readonly kind: "quiet" }>,
): ServiceRestorePointError | ServiceDataMigrationError => {
  const { service, store } = upgrade;
  const fail = (failure: CaptureFailure) => captureError(app, upgrade, failure);
  if (failure.kind === "absent")
    return fail({
      reason: "volume-missing",
      problem: "the database volume is no longer present.",
      remediation: `Find out what removed volume \`${store}\`. To start with an empty database, run \`lando start\`.`,
    });
  switch (failure.reason) {
    case "unproven-volume":
      return fail({
        problem: `the coordinated database volume could not be proven: ${failure.detail}.`,
        retry: `Inspect volume \`${store}\` with your container runtime and confirm it belongs to this app, then retry`,
      });
    case "binding-mismatch":
      return fail({
        problem: "the mounted database volume is not the locked physical volume.",
        retry: `Inspect the volume mounted by ${service} with your container runtime, then retry`,
      });
    case "generation-changed": {
      const problem = "another volume replaced the database volume while Lando was preparing the change.";
      const remediation = `Check that volume \`${store}\` holds the data you expect, then run \`lando start\`.`;
      return upgrade.migration === undefined
        ? new VolumeReplacedError({ ...errorFields(app, upgrade, problem), remediation })
        : migrationError(app, upgrade, { reason: "volume-replaced", problem, remediation });
    }
    case "container-present":
      return fail({
        reason: "container-not-ready",
        problem: `a container for ${service} is present (${failure.status}).`,
        remediation:
          "Run `lando destroy --keep-data` to remove the app's containers and keep its data, then run `lando start`.",
      });
    case "container-changed":
      return fail({
        reason: "container-not-ready",
        problem: `the database container is no longer the same stopped container (${failure.status}).`,
        remediation: `Run \`lando stop --service ${service}\`, then retry.`,
      });
    case "volume-held": {
      const { names, using } = volumeUsers(failure.holders);
      return fail({ reason: "volume-in-use", problem: `${using}.`, retry: `Stop ${names}, then retry` });
    }
    case "observation-failed":
      return fail({
        ...(failure.step === "container" ? { reason: "container-unobserved" } : {}),
        problem: OBSERVATION_FAILED[failure.step],
        cause: failure.cause,
      });
    case "capability-missing":
      return fail({ problem: "the provider could not prove the coordinated database storage." });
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
      captureError(plan.name, upgrade, {
        reason: "helper-image-unavailable",
        problem: "the snapshot helper image could not be acquired.",
        retry: "Check network access to the container registry and retry",
        cause,
      }),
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
  context.proven.set(service.name, quiet.identity);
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
  if ("reason" in verdict && upgrade.migration !== undefined)
    return yield* migrationError(app, upgrade, {
      problem: `the version of its data could not be verified: ${verdict.reason}.`,
      remediation: `Select ${upgrade.label} ${upgrade.from} again and check that the database starts, then retry.`,
      reason: "data-version-unknown" satisfies MigrationProblem,
    });
  if ("reason" in verdict)
    yield* warnDatabaseVersionUnverified({
      service: service.name,
      reason: verdict.reason,
      savesRestorePoint: context.mover !== undefined,
      warned: warnedUnverified,
    });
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
        // About the copy itself, which a move can go without too.
        mapFailures(
          (cause) =>
            new ServiceRestorePointError({
              ...errorFields(app, decided, "the snapshot could not be written."),
              remediation: withSkipAdvice("Check free disk space and the database volume, then retry"),
              cause,
            }),
        ),
      );
    }),
  } satisfies CaptureDecision;
});
