import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { type EnginePlacementRecord, isPodmanStorageIdentity } from "@lando/sdk/engine-placement";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { AppPlanBase, AppRef } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { requireOwningEngine } from "../providers/app-placement.ts";
import { EngineRecords } from "../providers/engine-records.ts";
import type { PendingStart } from "./accelerated-start-record.ts";

export const pendingStartStorageRecord = ({
  plan,
  record: { engineIdentity },
}: {
  readonly plan: AppPlanBase;
  readonly record: PendingStart;
}): EnginePlacementRecord => ({
  id: plan.id,
  provider: plan.provider,
  root: plan.root,
  fileSync: plan.fileSync,
  ...(engineIdentity === undefined ? {} : { engineIdentity }),
});

export const activationStorageRecords = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  provider: RuntimeProviderShape,
  hasUnplacedHolding: boolean,
) {
  const records = yield* Effect.serviceOption(EngineRecords);
  const groups =
    (Option.isNone(records) ? undefined : yield* records.value.groups(plan.provider, plan.root)) ?? [];
  if (
    provider.readEngineIdentity === undefined &&
    !isPodmanStorageIdentity(provider.engineIdentity) &&
    !groups.some(({ engine }) => isPodmanStorageIdentity(engine))
  )
    return [];
  const { id, provider: providerId, root } = plan;
  const unbound: EnginePlacementRecord = { id, provider: providerId, root };
  // Apparent applied state without a matching record or inventory is not storage proof.
  if (groups.length === 0) return hasUnplacedHolding ? [unbound] : [];
  return groups.map(
    ({ engine }): EnginePlacementRecord =>
      engine === undefined ? unbound : { ...unbound, engineIdentity: engine },
  );
});

/** A held provider must prove the marker; its construction-time observation cannot replace a reader. */
export const checkActivationStorage = (
  provider: RuntimeProviderShape,
  kind: AppRef["kind"],
  records: readonly (EnginePlacementRecord | undefined)[],
  readiness?: "before-preparation",
) =>
  requireOwningEngine(provider, kind, records, readiness).pipe(
    Effect.andThen(() =>
      kind === "user" &&
      provider.readEngineIdentity === undefined &&
      isPodmanStorageIdentity(provider.engineIdentity) &&
      records.some((record) => record?.provider === provider.id)
        ? Effect.fail(
            new ProviderUnavailableError({
              providerId: provider.id,
              operation: "storage-identity",
              message: "The selected provider cannot verify its cached Podman storage marker.",
              remediation: "Restore the original engine connection and retry.",
            }),
          )
        : Effect.void,
    ),
  );

export const withRecordedActivationStorage = <A, E, R>(
  holding: EnginePlacementRecord | undefined,
  body: Effect.Effect<A, E, R>,
) =>
  withTeardownStorage(
    holding?.engineIdentity === undefined
      ? undefined
      : { providerId: holding.provider, identity: holding.engineIdentity },
    body,
  );
