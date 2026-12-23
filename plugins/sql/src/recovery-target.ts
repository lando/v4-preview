import { VOLUME_OWNER_LABEL } from "@lando/container-runtime/labels";
import { isProviderError } from "@lando/redaction/provider-error";
import { mapFailures } from "@lando/sdk/command-result";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import type {
  SnapshotMetadata,
  VolumeIdentity,
  VolumeInfo,
  VolumeLocator,
  VolumeRef,
} from "@lando/sdk/schema";
import { type AppIdentity, ServiceName } from "@lando/sdk/schema";
import type { VolumeInitialization } from "@lando/sdk/services";
import { Effect, Option } from "effect";

import type { SqlMover } from "./actions.ts";
import { normalizeCommandFailure } from "./command-failure.ts";
import type { SqlCreds } from "./creds.ts";
import type { SqlFamily } from "./families.ts";
import {
  type ObservedSqlRuntime,
  type SqlRuntimeObservationDeps,
  observeDatabaseVersion,
  recoveryUnavailable,
  requireRuntimeIdentity,
  verifyRuntimeState,
} from "./runtime-observation.ts";
import { type SqlPlan, type SqlPlanService, sqlPlanIdentity } from "./views.ts";
import { requireDatabaseMount } from "./volume-target.ts";

export type SqlRecoveryDeps = SqlMover &
  SqlRuntimeObservationDeps & {
    readonly inspectVolume: (
      service: string,
      store: string,
      destination?: string,
    ) => Effect.Effect<VolumeInfo | undefined, unknown>;
    readonly locateVolume?: (volume: VolumeRef) => Effect.Effect<VolumeLocator, unknown>;
    readonly adoptVolume?: (
      service: string,
      store: string,
      destination?: string,
    ) => Effect.Effect<VolumeInfo | undefined, unknown>;
    readonly withVolumeLock: <A, E>(
      request: { readonly key: string; readonly name: string },
      body: Effect.Effect<A, E>,
    ) => Effect.Effect<A, E | unknown>;
    readonly initialization: (identity: VolumeIdentity) => Effect.Effect<VolumeInitialization, unknown>;
  };

export type SqlRecoveryContext = {
  readonly owner: AppIdentity;
  readonly running: boolean;
  readonly metadata: Exclude<SnapshotMetadata, { readonly capture: "offline-volume" }>;
  readonly volumeIdentity: VolumeIdentity;
  readonly volume: VolumeRef;
  readonly resume: Effect.Effect<void, unknown>;
  readonly suspend: Effect.Effect<void, unknown>;
  readonly verifyVolume: Effect.Effect<void, unknown>;
  readonly verifyStopped: Effect.Effect<void, unknown>;
};

export type SqlPhysicalContextInput = {
  readonly deps: SqlRecoveryDeps;
  readonly plan: SqlPlan;
  readonly service: SqlPlanService;
  readonly serviceName: string;
  readonly family: SqlFamily;
  readonly creds: SqlCreds;
  readonly env: import("@lando/sdk/schema").Environment;
  readonly label?: string;
  readonly format?: "tar" | "tar.gz" | "tar.zst";
  readonly preflight?: (context: SqlRecoveryContext) => Effect.Effect<void, unknown>;
  /** Series-only provenance for an offline restore. Do not start a server to query its version. */
  readonly offlineDataVersion?: NonNullable<SnapshotMetadata["dataVersion"]>;
  readonly adoptLegacy?: boolean;
};

type SqlPhysicalTargetBase = {
  readonly coordinationKey: string;
  readonly mountStore: string;
  readonly mountTarget?: string;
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

export type SqlPhysicalLockTarget = SqlPhysicalTarget | SqlLegacyPhysicalTarget;

const canonicalAppRoot = (plan: SqlPhysicalContextInput["plan"]): string =>
  plan.identity?.appRoot ?? plan.root;

export const resolvePhysicalTarget = Effect.fnUntraced(function* (input: SqlPhysicalContextInput) {
  const mount = yield* requireDatabaseMount(input.service, input.plan.id);
  const volume = yield* input.deps.inspectVolume(input.serviceName, mount.store, mount.target);
  if (volume === undefined) {
    return yield* Effect.fail(
      recoveryUnavailable(
        input.serviceName,
        "Physical volume provenance is unknown.",
        "Create a logical export before mutating this database.",
      ),
    );
  }
  const runtime = yield* requireRuntimeIdentity(
    input.serviceName,
    yield* input.deps.inspect(input.serviceName),
  );
  const base = {
    coordinationKey: volume.identity?.coordinationKey ?? "",
    mountStore: mount.store,
    ...(mount.target === undefined ? {} : { mountTarget: mount.target }),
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
          "Physical volume provenance belongs to a different owner or native volume.",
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
        "Physical volume provenance is unknown.",
        "Run `lando db:snapshot` to adopt and back up the mounted database before retrying.",
      ),
    );
  }
  const observedOwner = volume.labels?.[VOLUME_OWNER_LABEL];
  if (observedOwner !== undefined && observedOwner !== canonicalAppRoot(input.plan)) {
    return yield* Effect.fail(
      recoveryUnavailable(
        input.serviceName,
        "Physical volume provenance belongs to a different owner.",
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

export const resolvePhysicalContext = Effect.fnUntraced(function* (
  input: SqlPhysicalContextInput,
  target: SqlPhysicalTarget,
) {
  const version =
    input.offlineDataVersion === undefined
      ? {
          version: yield* observeDatabaseVersion({
            deps: input.deps,
            service: input.serviceName,
            family: input.family,
            creds: input.creds,
            env: input.env,
            runtime: target.runtime,
          }),
        }
      : { dataVersion: input.offlineDataVersion };
  const identity = target.identity;
  const verifyVolume = Effect.suspend(() =>
    input.deps.inspectVolume(input.serviceName, target.mountStore, target.mountTarget),
  ).pipe(
    Effect.flatMap((current) =>
      current?.identity?.coordinationKey === identity.coordinationKey &&
      current.identity.generation === identity.generation &&
      current.identity.ownerRoot === identity.ownerRoot &&
      current.identity.nativeName === identity.nativeName &&
      current.ref.store === target.volume.ref.store
        ? Effect.void
        : Effect.fail(
            new SqlRecoveryUnavailableError({
              message: `The mounted database volume for ${input.serviceName} changed.`,
              service: input.serviceName,
              reason: "The current mount does not match the locked physical target.",
              remediation: "Leave the database stopped and inspect its mounts before retrying recovery.",
            }),
          ),
    ),
  );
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
              : "Leave the database stopped, inspect the service container, and retry recovery.",
          ),
        );
      }),
      Effect.andThen(verifyRuntimeState(input.deps, input.serviceName, target.runtime, running)),
    );
  return {
    running: target.runtime.running,
    owner: sqlPlanIdentity(input.plan),
    volume: target.volume.ref,
    resume: exactTransition(true, input.deps.resume(input.serviceName, target.runtime)),
    suspend: exactTransition(false, input.deps.suspend(input.serviceName, target.runtime)),
    verifyVolume,
    verifyStopped: verifyRuntimeState(input.deps, input.serviceName, target.runtime, false),
    volumeIdentity: identity,
    metadata: {
      service: ServiceName.make(input.serviceName),
      volumeInstanceId: identity.generation,
      family: input.family,
      ...version,
      imageIdentity: target.runtime.imageIdentity,
      recoveryReason: "manual",
    } satisfies SnapshotMetadata,
  };
});
