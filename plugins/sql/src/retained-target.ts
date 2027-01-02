import {
  type DataVersionRead,
  prepareSnapshotHelper,
  readOfflineVersion,
} from "@lando/container-runtime/data-version-records";
import { volumeHoldersAdvice } from "@lando/container-runtime/ephemeral-data-helpers";
import { adoptionReceiptsFromSummary } from "@lando/container-runtime/native-ownership";
import {
  type BoundVolumeObservation,
  type ProveQuietVolumeInput,
  type QuietVolumeProof,
  type QuietVolumeRefusal,
  observeBoundContainerVolume,
  proveQuietVolume,
} from "@lando/container-runtime/quiet-volume";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  LANDO_DATA_ROOT_LABEL,
  PortablePath,
  type ServiceDataVersion,
  ServiceName,
  type SnapshotInfo,
  type VolumeMountPlan,
} from "@lando/sdk/schema";
import type { RuntimeProviderRegistry, RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, absurd } from "effect";

import type { SqlFamily } from "./families.ts";

type DatabaseVolume = Pick<ProveQuietVolumeInput, "expected"> & {
  readonly service: string;
  readonly store: string;
};

export type DatabaseVolumeDeps = {
  /** Prove the volume is this app's, unchanged, and in use by nothing that could write to it. */
  readonly proveQuiet: (
    input: DatabaseVolume & Pick<ProveQuietVolumeInput, "occupant" | "purpose">,
  ) => Effect.Effect<QuietVolumeProof>;
  /** Confirm that the volume mounted by a container that may be running is still the same one. */
  readonly observeMounted: (
    input: Omit<DatabaseVolume, "store"> & { readonly containerId: string; readonly target: string },
  ) => Effect.Effect<BoundVolumeObservation>;
};

export type OfflineSeriesReader = (input: {
  readonly service: string;
  readonly store: string;
  readonly target: string;
  readonly contract: ServiceDataVersion;
}) => Effect.Effect<DataVersionRead>;

export const exactSnapshotRetainedError = (input: {
  readonly service: string;
  readonly family: SqlFamily;
  readonly source: SnapshotInfo;
  readonly takesAnySeries: boolean;
}): SqlRecoveryUnavailableError => {
  const { service, family, source, takesAnySeries } = input;
  const version = source.metadata?.version;
  const displayFamily = source.metadata?.family ?? family;
  const retry = `retry \`lando db:restore ${source.id} --service ${service}\``;
  const anySeries = takesAnySeries
    ? ` If the Landofile already selects that version, run \`lando db:restore ${source.id} --service ${service} --any-series\` instead.`
    : "";
  return new SqlRecoveryUnavailableError({
    message: `Snapshot ${source.id} needs a ${service} container to restore into, and none exists.`,
    service,
    reason:
      version === undefined
        ? "This snapshot can only be restored into the exact image that took it."
        : `This snapshot can only be restored into the ${displayFamily} ${version} image that took it.`,
    remediation:
      version === undefined
        ? `Select the image that took the snapshot in the Landofile, run \`lando start\`, then ${retry}. If that image has changed, import a dump with \`lando db:import <dump> --service ${service}\` instead.`
        : `Select ${displayFamily} ${version} in the Landofile, run \`lando start\`, then ${retry}. If that image has been updated since, import a dump with \`lando db:import <dump> --service ${service}\` instead.${anySeries}`,
  });
};

export const makeDatabaseVolumeDeps = (input: {
  readonly provider: ProveQuietVolumeInput["provider"] &
    Pick<RuntimeProviderShape, "engineIdentity" | "readEngineIdentity">;
  readonly plan: AppPlanBase;
  readonly registry: Pick<RuntimeProviderRegistry["Service"], "resourceOwnership">;
}): DatabaseVolumeDeps => {
  const { provider, plan, registry } = input;
  return {
    proveQuiet: ({ service, store: storeName, expected, occupant, purpose }) => {
      const store = plan.stores.find((entry) => entry.name === storeName);
      if (store === undefined)
        return Effect.succeed({
          kind: "refused",
          reason: "unproven-volume",
          detail: `the app doesn't declare volume ${storeName}`,
        });
      return proveQuietVolume({
        provider,
        plan,
        service: ServiceName.make(service),
        store,
        expected,
        occupant,
        purpose,
        adoptionReceipts: (locator) =>
          locator.presence !== "present" ||
          locator.labels?.[LANDO_DATA_ROOT_LABEL] !== undefined ||
          plan.identity?.dataRoot === undefined ||
          registry.resourceOwnership === undefined
            ? Effect.succeed([])
            : registry
                .resourceOwnership(plan.provider, plan.root)
                .pipe(Effect.flatMap((summary) => adoptionReceiptsFromSummary(summary, provider))),
      });
    },
    observeMounted: ({ service, containerId, target, expected }) =>
      observeBoundContainerVolume({
        provider,
        plan,
        service: ServiceName.make(service),
        containerId,
        target: PortablePath.make(target),
        expected,
      }),
  };
};

const RETRY = "then run this command again.";

export const missingVolumeError = (service: string, providerId: string): SqlRecoveryUnavailableError =>
  new SqlRecoveryUnavailableError({
    message: `Cannot restore ${service}: its database volume does not exist on provider ${providerId}.`,
    service,
    reason: "A snapshot restores only into the volume it came from, on this provider.",
    remediation: `Check that you are using the original provider and app root; if the volume was removed, run \`lando start\`, then \`lando db:import <dump> --service ${service}\`.`,
  });

export const databaseVolumeError = (
  service: string,
  refusal: QuietVolumeRefusal,
): SqlRecoveryUnavailableError => {
  const fail = (message: string, reason: string, remediation: string, cause?: unknown) =>
    new SqlRecoveryUnavailableError({
      message,
      service,
      reason,
      remediation,
      ...(cause === undefined ? {} : { cause }),
    });
  switch (refusal.reason) {
    case "unproven-volume":
      return fail(
        `Lando can't confirm that the database volume for ${service} belongs to this app.`,
        `The volume could not be proven: ${refusal.detail}.`,
        "Run `lando storage:list` to see this app's volumes, and check that you are in the app folder that created the database.",
      );
    case "binding-mismatch":
    case "generation-changed":
      return fail(
        `The database volume for ${service} changed while Lando was working.`,
        "A different volume is in its place now.",
        `Check that no other command is changing this app, ${RETRY}`,
      );
    case "container-present":
      return fail(
        `A ${service} container was created while Lando was getting ready, so Lando replaced nothing.`,
        `A container for ${service} is ${refusal.status}.`,
        "Run this command again. It then works with that container.",
      );
    case "container-changed":
      return fail(
        `The ${service} container changed while Lando was working.`,
        refusal.status === "running"
          ? "It started again after Lando stopped it."
          : `Lando no longer finds the container it stopped as it left it (${refusal.status}).`,
        `Run \`lando stop --service ${service}\`, ${RETRY}`,
      );
    case "volume-held": {
      const { reason, remediation } = volumeHoldersAdvice(refusal.holders, "run this command again");
      return fail(
        `Other containers are using the database volume for ${service}.`,
        `Lando stopped because ${reason}.`,
        remediation,
      );
    }
    case "observation-failed":
      return fail(
        `Lando couldn't check the database volume for ${service}.`,
        refusal.step === "volume"
          ? "The volume's details could not be read."
          : refusal.step === "container"
            ? "The database container's state could not be read."
            : "The containers that use the volume could not be listed.",
        `Run \`lando doctor\` to check the container runtime, ${RETRY}`,
        refusal.cause,
      );
    case "capability-missing":
      return fail(
        `Lando can't check the database volume for ${service}.`,
        "The selected provider can't show who owns the volume and which containers use it.",
        "Move the data with `lando db:export` and `lando db:import` instead.",
      );
    default:
      return absurd(refusal);
  }
};

export const makeOfflineSeriesReader =
  (input: {
    readonly provider: Pick<RuntimeProviderShape, "id" | "capabilities" | "pullArtifact" | "run">;
    readonly plan: AppPlanBase;
  }): OfflineSeriesReader =>
  ({ service, store, target, contract }) => {
    if ((contract.series?.records ?? []).length === 0)
      return Effect.succeed<DataVersionRead>({ kind: "empty" });
    const planned = input.plan.services[ServiceName.make(service)]?.mounts.find(
      (entry): entry is VolumeMountPlan =>
        entry.type === "volume" && entry.store === store && entry.target === target,
    );
    const mount: VolumeMountPlan = planned ?? {
      type: "volume",
      store,
      target: PortablePath.make(target),
      readOnly: true,
    };
    return prepareSnapshotHelper(input.provider).pipe(
      Effect.andThen(readOfflineVersion({ provider: input.provider, plan: input.plan, mount, contract })),
      Effect.catch(() =>
        Effect.succeed<DataVersionRead>({
          kind: "unavailable",
          reason: "the storage helper could not read the database version record",
        }),
      ),
    );
  };
