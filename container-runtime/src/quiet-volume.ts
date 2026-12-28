import { withDeadline } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { runProbeDetailed } from "@lando/sdk/probe";
import {
  type AppPlanBase,
  type DataStorePlan,
  type PortablePath,
  ServiceName,
  type ServiceRunStatus,
  type VolumeIdentity,
  type VolumeLocator,
  type VolumeRef,
  clonedServiceParent,
  isIdleRunStatus,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape, ServiceRuntimeInfo } from "@lando/sdk/services";
import { Duration, Effect, Result } from "effect";
import type { AdoptionReceipt } from "./data-root-ownership.ts";
import type { VolumeHolder } from "./ephemeral-data-helpers.ts";
import { type PlannedVolumeLocation, provePlannedVolume } from "./planned-volume-proof.ts";

const OBSERVE_LIMIT = Duration.seconds(10);
const OBSERVE_ATTEMPTS = 3;

/**
 * Bound one read of a database's container or volume. A busy host can take several seconds to answer,
 * so a read that runs out of time is asked again; a read that fails is not.
 */
export const observeWithinLimit = <A, E>(
  read: Effect.Effect<A, E>,
  subject: { readonly providerId: string; readonly what: string },
): Effect.Effect<A, E | ProviderUnavailableError> =>
  runProbeDetailed(
    {
      id: "database-observation",
      policy: { maxAttempts: OBSERVE_ATTEMPTS },
      classify: ({ _tag }) => (_tag === "Completed" ? "green" : "red"),
    },
    withDeadline(Effect.interruptible(read), OBSERVE_LIMIT),
  ).pipe(
    Effect.flatMap(({ last }) =>
      last?.value._tag === "Completed"
        ? Effect.succeed(last.value.value)
        : Effect.fail(
            new ProviderUnavailableError({
              providerId: subject.providerId,
              operation: "observe-database",
              message: `The container runtime did not finish reading ${subject.what} within ${OBSERVE_ATTEMPTS * Duration.toSeconds(OBSERVE_LIMIT)} seconds.`,
              remediation:
                "The container runtime may be busy. Wait for other work to finish, then try again. If it keeps happening, run `lando doctor`.",
            }),
          ),
    ),
  );

/** A container that may be executing on the volume. `service` names one of the plans' own services. */
export type QuietVolumeHolder = VolumeHolder & { readonly service?: ServiceName };

/** `read` copies or inspects the data; `replace` swaps it out underneath whatever has it open. */
export type QuietVolumePurpose = "read" | "replace";

/**
 * The holders that must stop before `purpose` can go ahead. A container that provably isn't
 * executing never blocks, nor does a generated companion, which only inherits its parent's mounts.
 * The app's own authored services block a replacement but not a read. Plan services are inspected
 * only when an executing holder other than the occupant is left.
 */
export const blockingVolumeHolders = Effect.fnUntraced(function* (input: {
  readonly provider: Pick<RuntimeProviderShape, "inspect">;
  readonly plans: readonly AppPlanBase[];
  readonly store: string;
  readonly holders: readonly VolumeHolder[];
  readonly purpose: QuietVolumePurpose;
  readonly occupantId?: string | undefined;
}) {
  const executing = input.holders.filter(({ id, idle }) => idle !== true && id !== input.occupantId);
  if (executing.length === 0) return [];
  const blocking = new Map(executing.map((holder): [string, QuietVolumeHolder] => [holder.id, holder]));
  const inspected = new Set<string>();
  for (const plan of input.plans)
    for (const [name, service] of Object.entries(plan.services)) {
      const key = JSON.stringify([plan.id, name]);
      if (
        inspected.has(key) ||
        !service.mounts.some((mount) => mount.type === "volume" && mount.store === input.store)
      )
        continue;
      inspected.add(key);
      const own = ServiceName.make(name);
      const { containerId, status } = yield* observeWithinLimit(
        input.provider.inspect({ app: plan.id, service: own, plan }),
        { providerId: plan.provider, what: "a service container" },
      );
      const holder = containerId === undefined ? undefined : blocking.get(containerId);
      if (holder === undefined) continue;
      if (input.purpose === "read" || clonedServiceParent(service) !== undefined || isIdleRunStatus(status))
        blocking.delete(holder.id);
      else blocking.set(holder.id, { ...holder, service: own });
    }
  return [...blocking.values()];
});

export type QuietVolumeExpected = PlannedVolumeLocation & {
  readonly generation?: string | undefined;
};

export type QuietVolumeOccupant =
  | {
      readonly kind: "none";
      /**
       * What a container of this app proved about the volume before it was removed, under the lock the
       * caller still holds. Location and generation then identify it, even where its labels cannot.
       */
      readonly proven?: VolumeIdentity | undefined;
    }
  | {
      readonly kind: "stopped-container";
      readonly containerId: string;
      readonly imageIdentity: string;
      readonly target: PortablePath;
    };

export type QuietVolumeRefusal =
  | { readonly kind: "refused"; readonly reason: "unproven-volume"; readonly detail: string }
  | { readonly kind: "refused"; readonly reason: "binding-mismatch" }
  | {
      readonly kind: "refused";
      readonly reason: "generation-changed";
      readonly expected: string;
      readonly observed: string;
    }
  | { readonly kind: "refused"; readonly reason: "container-present"; readonly status: ServiceRunStatus }
  | {
      readonly kind: "refused";
      readonly reason: "container-changed";
      readonly status: ServiceRunStatus;
      readonly containerId?: string | undefined;
      readonly imageIdentity?: string | undefined;
    }
  | {
      readonly kind: "refused";
      readonly reason: "volume-held";
      readonly holders: readonly QuietVolumeHolder[];
    }
  | {
      readonly kind: "refused";
      readonly reason: "observation-failed";
      readonly step: "volume" | "container" | "holders";
      readonly cause: unknown;
    }
  | {
      readonly kind: "refused";
      readonly reason: "capability-missing";
      readonly capability: "locateVolume" | "observeBoundVolume" | "volumeHolders";
    };

export type QuietVolumeObservation =
  | { readonly kind: "absent" }
  | QuietVolumeRefusal
  | {
      readonly kind: "quiet";
      readonly ref: VolumeRef;
      readonly identity: VolumeIdentity;
    };

export type QuietVolumeProof =
  | { readonly kind: "absent" }
  | QuietVolumeRefusal
  | {
      readonly kind: "quiet";
      readonly ref: VolumeRef;
      readonly identity: VolumeIdentity;
      readonly recheck: Effect.Effect<QuietVolumeObservation>;
    };

export type QuietVolumeProvider = Pick<
  RuntimeProviderShape,
  "id" | "inspect" | "locateVolume" | "observeBoundVolume" | "volumeHolders"
>;

export interface ProveQuietVolumeInput {
  readonly provider: QuietVolumeProvider;
  readonly plan: AppPlanBase;
  readonly service: ServiceName;
  readonly store: DataStorePlan;
  readonly expected: QuietVolumeExpected;
  readonly occupant: QuietVolumeOccupant;
  readonly purpose: QuietVolumePurpose;
  readonly adoptionReceipts?:
    | ((locator: VolumeLocator) => Effect.Effect<readonly AdoptionReceipt[], unknown>)
    | undefined;
}

export type BoundVolumeObservation =
  | { readonly kind: "matched"; readonly ref: VolumeRef; readonly identity: VolumeIdentity }
  | Extract<
      QuietVolumeRefusal,
      {
        readonly reason:
          | "capability-missing"
          | "observation-failed"
          | "binding-mismatch"
          | "generation-changed";
      }
    >;

/** Pure identity check that an observed container belongs to this service and provider. */
export const matchesServiceContainer = (
  plan: AppPlanBase,
  providerId: string,
  service: ServiceName,
  runtime: ServiceRuntimeInfo,
  expected?: { readonly containerId: string; readonly imageIdentity: string },
): boolean =>
  runtime.containerId !== undefined &&
  runtime.imageIdentity !== undefined &&
  runtime.app === plan.id &&
  runtime.appRoot === planAppIdentity(plan).appRoot &&
  runtime.service === service &&
  runtime.providerId === providerId &&
  (expected === undefined ||
    (runtime.containerId === expected.containerId && runtime.imageIdentity === expected.imageIdentity));

const observationFailed = (step: "volume" | "container" | "holders", cause: unknown) =>
  ({ kind: "refused", reason: "observation-failed", step, cause }) as const;

/** Observe and verify a container-bound volume's owner, physical binding, and generation. */
export const observeBoundContainerVolume = Effect.fnUntraced(function* (input: {
  readonly provider: Pick<QuietVolumeProvider, "observeBoundVolume">;
  readonly plan: AppPlanBase;
  readonly service: ServiceName;
  readonly containerId: string;
  readonly target: PortablePath;
  readonly expected: QuietVolumeExpected;
}): Effect.fn.Return<BoundVolumeObservation> {
  const { provider, plan, service, containerId, target, expected } = input;
  const observe = provider.observeBoundVolume;
  if (observe === undefined)
    return { kind: "refused", reason: "capability-missing", capability: "observeBoundVolume" };
  const observed = yield* observeWithinLimit(
    observe({ app: plan.id, service, plan, expectedContainerId: containerId }, target),
    { providerId: plan.provider, what: "the database volume" },
  ).pipe(Effect.result);
  if (Result.isFailure(observed)) return observationFailed("volume", observed.failure);
  const volume = observed.success;
  const physical = volume.identity;
  const ownerRoot = planAppIdentity(plan).appRoot;
  const sameBinding =
    physical !== undefined &&
    volume.ref.app === planDataId(plan) &&
    volume.ref.store === physical.nativeName &&
    physical.ownerRoot === ownerRoot &&
    physical.nativeName === expected.nativeName &&
    physical.coordinationKey === expected.coordinationKey;
  if (!sameBinding) return { kind: "refused", reason: "binding-mismatch" };
  if (expected.generation !== undefined && physical.generation !== expected.generation)
    return {
      kind: "refused",
      reason: "generation-changed",
      expected: expected.generation,
      observed: physical.generation,
    };
  return { kind: "matched", ref: volume.ref, identity: physical };
});

const observePlannedOwnerAndGeneration = Effect.fnUntraced(function* (input: {
  readonly provider: Pick<QuietVolumeProvider, "locateVolume">;
  readonly plan: AppPlanBase;
  readonly store: DataStorePlan;
  readonly expected: QuietVolumeExpected;
  readonly adoptionReceipts?:
    | ((locator: VolumeLocator) => Effect.Effect<readonly AdoptionReceipt[], unknown>)
    | undefined;
  readonly proven?: VolumeIdentity | undefined;
}): Effect.fn.Return<
  | { readonly kind: "absent" }
  | { readonly kind: "matched"; readonly ref: VolumeRef; readonly identity: VolumeIdentity }
  | QuietVolumeRefusal
> {
  const { provider, plan, store, expected, adoptionReceipts, proven } = input;
  const ref: VolumeRef = { app: planDataId(plan), store: store.name, scope: store.scope };
  const located = yield* Effect.result(provider.locateVolume(ref));
  if (Result.isFailure(located)) return observationFailed("volume", located.failure);
  const locator = located.success;
  const { identity } = locator;
  if (
    locator.presence === "present" &&
    identity !== undefined &&
    identity.generation === proven?.generation &&
    identity.ownerRoot === proven.ownerRoot &&
    [locator, identity, proven].every(
      ({ nativeName, coordinationKey }) =>
        nativeName === expected.nativeName && coordinationKey === expected.coordinationKey,
    )
  )
    return { kind: "matched", ref, identity };
  let receipts: readonly AdoptionReceipt[] = [];
  if (
    locator.presence === "present" &&
    locator.identity?.origin === "created" &&
    adoptionReceipts !== undefined
  ) {
    const read = yield* Effect.result(adoptionReceipts(locator));
    if (Result.isFailure(read)) return observationFailed("volume", read.failure);
    receipts = read.success;
  }
  const proof = provePlannedVolume({ plan, store, expected, locator, receipts });
  switch (proof.kind) {
    case "absent":
      return { kind: "absent" };
    case "unproven":
      return { kind: "refused", reason: "unproven-volume", detail: proof.detail };
    case "present":
      if (expected.generation !== undefined && proof.identity.generation !== expected.generation)
        return {
          kind: "refused",
          reason: "generation-changed",
          expected: expected.generation,
          observed: proof.identity.generation,
        };
      return { kind: "matched", ref, identity: proof.identity };
    default:
      return proof satisfies never;
  }
});

const observeQuiet = Effect.fnUntraced(function* (
  input: ProveQuietVolumeInput,
  reclaimStaleHelpers: boolean,
): Effect.fn.Return<QuietVolumeObservation> {
  const { provider, plan, service, store, expected, occupant, purpose, adoptionReceipts } = input;
  const volume =
    occupant.kind === "none"
      ? yield* observePlannedOwnerAndGeneration({
          provider,
          plan,
          store,
          expected,
          adoptionReceipts,
          proven: occupant.proven,
        })
      : yield* observeBoundContainerVolume({
          provider,
          plan,
          service,
          containerId: occupant.containerId,
          target: occupant.target,
          expected,
        });
  if (volume.kind !== "matched") return volume;

  const inspected = yield* observeWithinLimit(provider.inspect({ app: plan.id, service, plan }), {
    providerId: plan.provider,
    what: "the database container",
  }).pipe(Effect.result);
  if (Result.isFailure(inspected)) return observationFailed("container", inspected.failure);
  const runtime = inspected.success;
  if (occupant.kind === "none") {
    if (runtime.status !== "absent")
      return { kind: "refused", reason: "container-present", status: runtime.status };
  } else {
    const validStopped =
      matchesServiceContainer(plan, provider.id, service, runtime, occupant) &&
      isIdleRunStatus(runtime.status) &&
      runtime.status !== "absent";
    if (!validStopped)
      return {
        kind: "refused",
        reason: "container-changed",
        status: runtime.status,
        ...(runtime.containerId === undefined ? {} : { containerId: runtime.containerId }),
        ...(runtime.imageIdentity === undefined ? {} : { imageIdentity: runtime.imageIdentity }),
      };
  }

  const holders = yield* Effect.result(
    provider.volumeHolders(volume.ref, reclaimStaleHelpers ? { reclaimStaleHelpers: true } : undefined),
  );
  if (Result.isFailure(holders)) return observationFailed("holders", holders.failure);
  const blocking = yield* Effect.result(
    blockingVolumeHolders({
      provider,
      plans: [plan],
      store: store.name,
      holders: holders.success,
      purpose,
      occupantId: occupant.kind === "stopped-container" ? occupant.containerId : undefined,
    }),
  );
  if (Result.isFailure(blocking)) return observationFailed("container", blocking.failure);
  if (blocking.success.length > 0)
    return { kind: "refused", reason: "volume-held", holders: blocking.success };

  return { kind: "quiet", ref: volume.ref, identity: volume.identity };
});

/**
 * Prove under an already held physical volume lock that a volume belongs to the expected owner and
 * generation, matches its allowed occupant (`none` or one exact stopped container), and has nothing
 * else executing on it that `purpose` cannot share it with. Reclaims stale helpers only on entry;
 * `recheck` only observes.
 */
export const proveQuietVolume = Effect.fnUntraced(function* (
  input: ProveQuietVolumeInput,
): Effect.fn.Return<QuietVolumeProof> {
  const initial = yield* observeQuiet(input, true);
  if (initial.kind !== "quiet") return initial;
  const pinnedInput: ProveQuietVolumeInput = {
    ...input,
    expected: { ...input.expected, generation: initial.identity.generation },
  };
  return {
    kind: "quiet",
    ref: initial.ref,
    identity: initial.identity,
    recheck: Effect.suspend(() => observeQuiet(pinnedInput, false)),
  };
});
