import { VOLUME_OWNER_LABEL } from "@lando/container-runtime/labels";
import type {
  QuietVolumeObservation,
  QuietVolumeOccupant,
  QuietVolumePurpose,
  QuietVolumeRefusal,
} from "@lando/container-runtime/quiet-volume";
import { isProviderError } from "@lando/redaction/provider-error";
import { mapFailures } from "@lando/sdk/command-result";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import type {
  SnapshotInfo,
  SnapshotMetadata,
  VolumeIdentity,
  VolumeInfo,
  VolumeLocator,
  VolumeRef,
} from "@lando/sdk/schema";
import { type AppIdentity, PortablePath, ServiceName } from "@lando/sdk/schema";
import type { VolumeInitialization } from "@lando/sdk/services";
import { Effect, Option, Ref, absurd } from "effect";

import type { SqlMover } from "./actions.ts";
import { CheckpointRecoveryObservation } from "./checkpoint-recovery-observation.ts";
import { normalizeCommandFailure } from "./command-failure.ts";
import type { SqlFamily } from "./families.ts";
import type { InterruptedRestoreFinisher } from "./interrupted-restore.ts";
import type { RestoreMatch } from "./restore-data-series.ts";
import {
  type DatabaseVolumeDeps,
  type OfflineSeriesReader,
  databaseVolumeError,
  exactSnapshotRetainedError,
  missingVolumeError,
} from "./retained-target.ts";
import {
  type ObservedSqlRuntime,
  type SqlRuntimeObservationDeps,
  recoveryUnavailable,
  requireRuntimeIdentity,
  sameRuntime,
  verifyRuntimeState,
} from "./runtime-observation.ts";
import { requireRestoreVolumeIdentity } from "./snapshot-compatibility.ts";
import { type SqlPlan, type SqlPlanService, sqlPlanIdentity } from "./views.ts";
import { requireDatabaseMount, volumeRefForMount } from "./volume-target.ts";

export type SqlRecoveryDeps = SqlMover &
  SqlRuntimeObservationDeps &
  DatabaseVolumeDeps & {
    readonly locateVolume?: (volume: VolumeRef) => Effect.Effect<VolumeLocator, unknown>;
    readonly inspectVolume: (
      service: string,
      store: string,
      destination?: string,
    ) => Effect.Effect<VolumeInfo | undefined, unknown>;
    readonly adoptVolume?: (
      service: string,
      store: string,
      destination?: string,
    ) => Effect.Effect<VolumeInfo | undefined, unknown>;
    readonly readOfflineSeries?: OfflineSeriesReader;
    readonly finishInterrupted: InterruptedRestoreFinisher;
    readonly withVolumeLock: <A, E>(
      request: { readonly key: string; readonly name: string },
      body: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | unknown>;
    /** Has the next start read the data's version instead of trusting the applied plan's. */
    readonly recordRestoredData: (volume: VolumeIdentity) => Effect.Effect<void, unknown>;
    readonly initialization: (identity: VolumeIdentity) => Effect.Effect<VolumeInitialization, unknown>;
  };

/** `unproven`: the data is half replaced, or this container is not known to open it. */
export type EarlierRestoreState = "unproven" | "unchanged" | "usable";

export type SqlContainerRuntime = {
  readonly kind: "container";
  readonly identity: ObservedSqlRuntime;
  readonly running: boolean;
  readonly suspend: Effect.Effect<void, unknown>;
  readonly resume: Effect.Effect<void, unknown>;
  /** Whether a failure may start the database again. False once its files may not suit it. */
  readonly mayRestart: Effect.Effect<boolean>;
  /** Records what finishing an earlier restore did to the data, and so whether a failure may restart. */
  readonly recordEarlierRestore: (state: EarlierRestoreState) => Effect.Effect<void>;
};

export type SqlRecoveryRuntime = SqlContainerRuntime | { readonly kind: "retained" };

/** A volume nothing is writing to. Both checks confirm that again right before a use. */
export type QuietDatabaseVolume = {
  readonly confirm: Effect.Effect<void, SqlRecoveryUnavailableError>;
  /** The last check before the data is replaced. From then on the data must be settled before it is opened. */
  readonly beforeCommit: Effect.Effect<void, SqlRecoveryUnavailableError>;
  /** The mover's word that the volume holds the snapshot's data. */
  readonly onCommit: () => void;
};

/**
 * How far this command got replacing the live data. `earlier` means only that it had to finish an
 * earlier restore, which may have changed the data.
 */
export type DataReplacement = "none" | "earlier" | "attempted" | Exclude<ReplacementOutcome, "unchanged">;

/** What became of an attempt. The last two mean that the volume it wrote to is gone, or is another one. */
export type ReplacementOutcome = "unchanged" | "replaced" | "volume-absent" | "generation-changed";

/**
 * Whether the database runs, and whether that is this command's doing. `restarted` means that it stopped
 * the database and the container runs again; `still-stopped` covers a missing container.
 */
export type DatabaseState = "running" | "restarted" | "stopped" | "still-stopped";

export type SqlRecoveryContext = {
  readonly owner: AppIdentity;
  readonly runtime: SqlRecoveryRuntime;
  readonly metadata: SnapshotMetadata;
  readonly volumeIdentity: VolumeIdentity;
  readonly volume: VolumeRef;
  readonly mountTarget: string;
  readonly replacement: Effect.Effect<DataReplacement>;
  /** Records what became of an attempt, which decides whether a failure may start the database again. */
  readonly settleReplacement: (outcome: ReplacementOutcome) => void;
  readonly state: Effect.Effect<DatabaseState>;
  /** The running or stopped container still mounts the locked volume. */
  readonly verifyVolume: Effect.Effect<void, SqlRecoveryUnavailableError>;
  /** Run after the database stops. */
  readonly proveQuiet: (purpose: QuietVolumePurpose) => Effect.Effect<QuietDatabaseVolume, unknown>;
};

export type SqlPhysicalRestore = RestoreMatch & { readonly source: SnapshotInfo };

export type SqlPhysicalContextInput = {
  readonly deps: SqlRecoveryDeps;
  readonly plan: SqlPlan;
  readonly planSource: "applied" | "desired";
  readonly providerId: string;
  readonly service: SqlPlanService;
  readonly serviceName: string;
  readonly family: SqlFamily;
  readonly observeVersion?: (runtime: ObservedSqlRuntime) => Effect.Effect<string, unknown>;
  readonly label?: string;
  readonly format?: "tar" | "tar.gz" | "tar.zst";
  readonly preflight?: (context: SqlRecoveryContext) => Effect.Effect<void, unknown>;
  readonly restore?: SqlPhysicalRestore;
  readonly adoptLegacy?: boolean;
  readonly checkpointCapture?: boolean;
};

type SqlPhysicalTargetBase = {
  readonly coordinationKey: string;
  readonly mountStore: string;
  readonly mountTarget: string;
  readonly runtime: ObservedSqlRuntime;
};

export type SqlPhysicalTarget = SqlPhysicalTargetBase & {
  readonly _tag: "identified";
  readonly identity: VolumeIdentity;
  readonly volume: VolumeInfo & { readonly identity: VolumeIdentity };
};

export type SqlLegacyPhysicalTarget = SqlPhysicalTargetBase & {
  readonly _tag: "legacy";
  readonly volume: VolumeInfo & { readonly provenance: "legacy" };
};

export type SqlRetainedPhysicalTarget = {
  readonly _tag: "retained";
  readonly coordinationKey: string;
  readonly mountStore: string;
  readonly mountTarget: string;
  readonly volumeRef: VolumeRef;
  readonly identity: VolumeIdentity;
};

export type SqlPhysicalLockTarget = SqlPhysicalTarget | SqlLegacyPhysicalTarget | SqlRetainedPhysicalTarget;

export type SqlIdentifiedLockTarget = SqlPhysicalTarget | SqlRetainedPhysicalTarget;

const canonicalAppRoot = (plan: SqlPhysicalContextInput["plan"]): string =>
  plan.identity?.appRoot ?? plan.root;

export const resolvePhysicalTarget = Effect.fnUntraced(function* (
  input: SqlPhysicalContextInput,
): Effect.fn.Return<SqlPhysicalLockTarget, unknown> {
  const mount = yield* requireDatabaseMount(input.service, input.plan.id);
  const observed = yield* input.deps.inspect(input.serviceName);
  if (observed.status === "missing") {
    if (input.restore !== undefined || input.checkpointCapture === true) {
      const volumeRef = volumeRefForMount(input.plan, mount.store);
      const locate = input.deps.locateVolume;
      if (locate === undefined)
        return yield* Effect.fail(
          databaseVolumeError(input.serviceName, {
            kind: "refused",
            reason: "capability-missing",
            capability: "locateVolume",
          }),
        );
      const { presence, identity } = yield* locate(volumeRef);
      if (presence === "absent")
        return yield* Effect.fail(missingVolumeError(input.serviceName, input.providerId));
      if (identity === undefined)
        return yield* Effect.fail(
          databaseVolumeError(input.serviceName, {
            kind: "refused",
            reason: "unproven-volume",
            detail: "it is not a volume this Lando created",
          }),
        );
      if (input.restore?.kind === "exact") {
        yield* requireRestoreVolumeIdentity({
          source: input.restore.source,
          service: input.serviceName,
          volumeInstanceId: identity.generation,
          volume: volumeRef,
        });
        return yield* Effect.fail(
          exactSnapshotRetainedError({
            service: input.serviceName,
            family: input.family,
            source: input.restore.source,
            takesAnySeries: input.restore.takesAnySeries,
          }),
        );
      }
      return {
        _tag: "retained" as const,
        coordinationKey: identity.coordinationKey,
        mountStore: mount.store,
        mountTarget: mount.target,
        volumeRef,
        identity,
      } satisfies SqlRetainedPhysicalTarget;
    }
    return yield* Effect.fail(
      recoveryUnavailable(
        input.serviceName,
        "The target database container does not exist.",
        "Start the intended app configuration normally, then retry after inspecting the created runtime.",
      ),
    );
  }
  if (input.planSource === "desired") {
    return yield* Effect.fail(
      new SqlRecoveryUnavailableError({
        message: `Cannot restore ${input.serviceName} without an applied plan while its container still exists.`,
        service: input.serviceName,
        reason: `A container for ${input.serviceName} is ${observed.status} on provider ${input.providerId} without an applied plan.`,
        remediation:
          "Inspect or remove the lingering container (for example with `lando destroy --keep-data`), then retry.",
      }),
    );
  }
  const volume = yield* input.deps.inspectVolume(input.serviceName, mount.store, mount.target);
  if (volume === undefined) {
    return yield* Effect.fail(
      recoveryUnavailable(
        input.serviceName,
        "Lando can't tell which app owns the mounted database volume.",
        "Create a logical export before mutating this database.",
      ),
    );
  }
  const runtime = yield* requireRuntimeIdentity(input.serviceName, observed);
  const base = {
    coordinationKey: volume.identity?.coordinationKey ?? "",
    mountStore: mount.store,
    mountTarget: mount.target,
    runtime,
  };
  if (volume.identity !== undefined) {
    if (
      volume.identity.ownerRoot !== canonicalAppRoot(input.plan) ||
      volume.identity.nativeName !== volume.ref.store
    ) {
      return yield* Effect.fail(
        recoveryUnavailable(
          input.serviceName,
          "The mounted database volume belongs to a different app, or is not the volume this app uses.",
          "Create a logical export before mutating this database.",
        ),
      );
    }
    return {
      ...base,
      _tag: "identified" as const,
      coordinationKey: volume.identity.coordinationKey,
      identity: volume.identity,
      volume: { ...volume, identity: volume.identity },
    } satisfies SqlPhysicalTarget;
  }
  const locate = input.deps.locateVolume;
  if (input.adoptLegacy !== true || volume.provenance !== "legacy" || locate === undefined) {
    return yield* Effect.fail(
      recoveryUnavailable(
        input.serviceName,
        "Lando can't tell which app owns the mounted database volume.",
        "Run `lando db:snapshot` to adopt and back up the mounted database before retrying.",
      ),
    );
  }
  const observedOwner = volume.labels?.[VOLUME_OWNER_LABEL];
  if (observedOwner !== undefined && observedOwner !== canonicalAppRoot(input.plan)) {
    return yield* Effect.fail(
      recoveryUnavailable(
        input.serviceName,
        "The mounted database volume belongs to a different app.",
        "Create a logical export from the owning app instead of adopting this volume.",
      ),
    );
  }
  const locator = yield* locate(volume.ref);
  if (
    locator.nativeName !== volume.ref.store ||
    locator.identity !== undefined ||
    locator.coordinationKey.length === 0
  ) {
    return yield* Effect.fail(
      recoveryUnavailable(
        input.serviceName,
        "The mounted legacy volume could not be located without conflicting identity.",
        "Inspect the mounted native volume before retrying `lando db:snapshot`.",
      ),
    );
  }
  return {
    ...base,
    _tag: "legacy" as const,
    coordinationKey: locator.coordinationKey,
    volume: { ...volume, provenance: "legacy" as const },
  } satisfies SqlLegacyPhysicalTarget;
});

/** The refusal says nothing about the database's own container or volume having changed. */
const isSafeToRestart = ({ reason }: QuietVolumeRefusal): boolean =>
  reason === "volume-held" || reason === "observation-failed" || reason === "capability-missing";

export const resolvePhysicalContext = Effect.fnUntraced(function* (
  input: SqlPhysicalContextInput,
  target: SqlIdentifiedLockTarget,
  earlierDataUnchanged: boolean,
): Effect.fn.Return<SqlRecoveryContext, unknown> {
  const recoveryCapture = input.checkpointCapture === true ? yield* CheckpointRecoveryObservation : undefined;
  const observed = recoveryCapture?.observed;
  if (
    recoveryCapture !== undefined &&
    ((target._tag === "identified" && target.runtime.running) ||
      (observed !== undefined &&
        (target._tag !== "identified" ||
          !sameRuntime(observed.runtime, target.runtime) ||
          observed.generation !== target.identity.generation)))
  )
    return yield* recoveryUnavailable(
      input.serviceName,
      "The database runtime or volume changed before the stopped recovery capture.",
      "Inspect the service container and volume before retrying the checkpoint restore.",
    );
  const recoveryVersion = earlierDataUnchanged ? observed?.version : undefined;
  const seriesRestore = input.restore?.kind === "series" ? input.restore.plan : undefined;
  let own: Exclude<DataReplacement, "earlier"> = "none";
  let earlier: EarlierRestoreState = "unchanged";
  const settleReplacement = (outcome: ReplacementOutcome) => {
    own = outcome === "unchanged" ? "none" : outcome;
  };
  const replacement = Effect.sync(
    (): DataReplacement => (own !== "none" || earlier === "unchanged" ? own : "earlier"),
  );
  const quietVolume = Effect.fnUntraced(function* (
    occupant: QuietVolumeOccupant,
    purpose: QuietVolumePurpose,
    forbidRestart: Effect.Effect<void> = Effect.void,
  ): Effect.fn.Return<QuietDatabaseVolume, unknown> {
    const refuse = (observed: Exclude<QuietVolumeObservation, { readonly kind: "quiet" }>) =>
      observed.kind === "absent"
        ? forbidRestart.pipe(
            Effect.andThen(Effect.fail(missingVolumeError(input.serviceName, input.providerId))),
          )
        : (isSafeToRestart(observed) ? Effect.void : forbidRestart).pipe(
            Effect.andThen(Effect.fail(databaseVolumeError(input.serviceName, observed))),
          );
    const proof = yield* input.deps.proveQuiet({
      service: input.serviceName,
      store: target.mountStore,
      expected: target.identity,
      occupant,
      purpose,
    });
    if (proof.kind !== "quiet") return yield* refuse(proof);
    const confirm = proof.recheck.pipe(
      Effect.flatMap((observed) => (observed.kind === "quiet" ? Effect.void : refuse(observed))),
    );
    return {
      confirm,
      beforeCommit: confirm.pipe(
        Effect.andThen(
          Effect.sync(() => {
            own = "attempted";
          }),
        ),
      ),
      onCommit: () => settleReplacement("replaced"),
    };
  });
  switch (target._tag) {
    case "retained": {
      return {
        owner: sqlPlanIdentity(input.plan),
        runtime: { kind: "retained" },
        volume: target.volumeRef,
        mountTarget: target.mountTarget,
        replacement,
        settleReplacement,
        state: Effect.succeed("still-stopped"),
        verifyVolume: Effect.void,
        proveQuiet: (purpose) => quietVolume({ kind: "none" }, purpose),
        volumeIdentity: target.identity,
        metadata: {
          capture: "offline-volume",
          service: ServiceName.make(input.serviceName),
          volumeInstanceId: target.identity.generation,
          family: input.family,
          ...(seriesRestore?.appliedDataVersion === undefined
            ? {}
            : { dataVersion: seriesRestore.appliedDataVersion }),
          recoveryReason: "restore",
        } satisfies SnapshotMetadata,
      };
    }
    case "identified": {
      const observedVersion =
        seriesRestore !== undefined && target.runtime.running && input.observeVersion !== undefined
          ? // A server too broken to answer is often why the user is restoring.
            yield* input.observeVersion(target.runtime).pipe(Effect.catch(() => Effect.succeed(undefined)))
          : undefined;
      const version =
        seriesRestore !== undefined
          ? {
              ...(observedVersion === undefined ? {} : { version: observedVersion }),
              ...(seriesRestore.appliedDataVersion === undefined
                ? {}
                : { dataVersion: seriesRestore.appliedDataVersion }),
            }
          : input.checkpointCapture === true && !target.runtime.running
            ? recoveryVersion === undefined
              ? {}
              : { version: recoveryVersion }
            : input.observeVersion === undefined
              ? yield* Effect.fail(
                  recoveryUnavailable(
                    input.serviceName,
                    "Database version observation is unavailable.",
                    "Create a logical export before mutating this database.",
                  ),
                )
              : { version: yield* input.observeVersion(target.runtime) };
      const mountTarget = PortablePath.make(target.mountTarget);
      const { containerId, imageIdentity } = target.runtime;
      const verifyVolume = input.deps
        .observeMounted({
          service: input.serviceName,
          containerId,
          target: mountTarget,
          expected: target.identity,
        })
        .pipe(
          Effect.flatMap((observed) =>
            observed.kind === "matched"
              ? Effect.void
              : Effect.fail(databaseVolumeError(input.serviceName, observed)),
          ),
        );
      const restartable = yield* Ref.make(true);
      const forbidRestart = Ref.set(restartable, false);
      const exactTransition = (running: boolean, transition: Effect.Effect<void, unknown>) =>
        transition.pipe(
          mapFailures((error) => {
            if (isProviderError(error)) return error;
            return Option.getOrElse(normalizeCommandFailure(error), () =>
              recoveryUnavailable(
                input.serviceName,
                running
                  ? "The inspected database runtime could not be resumed after recovery."
                  : "The inspected database runtime could not be stopped before recovery.",
                running
                  ? "Inspect the database runtime before retrying or restoring the reported recovery snapshot."
                  : "Run `lando doctor` to check the container runtime, then run this command again.",
              ),
            );
          }),
          Effect.andThen(
            verifyRuntimeState(input.deps, input.serviceName, target.runtime, running).pipe(
              // The container is not the one Lando stopped, or not in the state Lando left it.
              Effect.tapError((error) =>
                error instanceof SqlRecoveryUnavailableError ? forbidRestart : Effect.void,
              ),
            ),
          ),
        );
      const stop = yield* Ref.make<"none" | "stopped" | "start-failed">("none");
      const resume = exactTransition(true, input.deps.resume(input.serviceName, target.runtime)).pipe(
        Effect.andThen(Ref.set(stop, "none")),
        // Trying the same start again would only fail again.
        Effect.tapError(() => forbidRestart.pipe(Effect.andThen(Ref.set(stop, "start-failed")))),
      );
      return {
        owner: sqlPlanIdentity(input.plan),
        runtime: {
          kind: "container",
          identity: target.runtime,
          running: target.runtime.running,
          resume,
          mayRestart: Ref.get(restartable).pipe(
            Effect.map((restartable) => restartable && own === "none" && earlier !== "unproven"),
          ),
          recordEarlierRestore: (state) =>
            Effect.sync(() => {
              earlier = state;
            }),
          // A stop that is cancelled or fails partway can still stop the database.
          suspend: Ref.set(stop, "stopped").pipe(
            Effect.andThen(exactTransition(false, input.deps.suspend(input.serviceName, target.runtime))),
            Effect.uninterruptible,
          ),
        },
        volume: { ...volumeRefForMount(input.plan, target.volume.ref.store), ...target.volume.ref },
        mountTarget: target.mountTarget,
        replacement,
        settleReplacement,
        // A start that was cancelled or failed its readiness check, or someone else, may have left it running.
        state: Ref.get(stop).pipe(
          Effect.flatMap(
            (stopped): Effect.Effect<DatabaseState> =>
              stopped === "none"
                ? Effect.succeed(target.runtime.running ? "running" : "still-stopped")
                : input.deps.inspect(input.serviceName).pipe(
                    Effect.map(({ running }) =>
                      // The error already says that a failed start left the database unusable.
                      !running ? "stopped" : stopped === "start-failed" ? "running" : "restarted",
                    ),
                    Effect.catch(() => Effect.succeed("stopped" as const)),
                  ),
          ),
        ),
        verifyVolume,
        proveQuiet: (purpose) =>
          quietVolume(
            { kind: "stopped-container", containerId, imageIdentity, target: mountTarget },
            purpose,
            forbidRestart,
          ),
        volumeIdentity: target.identity,
        metadata: {
          service: ServiceName.make(input.serviceName),
          volumeInstanceId: target.identity.generation,
          family: input.family,
          ...version,
          imageIdentity,
          recoveryReason: "manual",
        } satisfies SnapshotMetadata,
      };
    }
    default:
      return absurd(target);
  }
});
