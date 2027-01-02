import type { InventoryGroup } from "@lando/container-runtime/provider-assembly";
import type { AppResolveError, NoProviderInstalledError } from "@lando/sdk/errors";
import type { AbsolutePath, AppId, AppPlanBase, EngineIdentity, ProviderId } from "@lando/sdk/schema";
import type { ProviderError, ProviderRuntimeSnapshot } from "@lando/sdk/services";
import { Context, Effect, type Layer } from "effect";
import type { AppliedStateProvider } from "./applied-state-resolution.ts";

/** One engine that recorded holdings for a root, as reported to a user. */
export interface RecordedEngineHolding {
  readonly engine: EngineIdentity;
  readonly kind: "applied-plan" | "inventory";
  readonly appRoots: ReadonlyArray<AbsolutePath>;
}

/**
 * What one provider's records prove about a root. `observed` covers a root this engine holds or
 * that has no attributed record; `foreign` means every attributed record names another engine, so
 * this engine's silence is not absence; `unavailable` means the records could not be checked.
 */
export type RootRecordEvidence =
  | { readonly kind: "observed"; readonly foreign: ReadonlyArray<RecordedEngineHolding> }
  | {
      readonly kind: "foreign";
      readonly recorded: EngineIdentity;
      readonly current: EngineIdentity;
      readonly foreign: ReadonlyArray<RecordedEngineHolding>;
    }
  | {
      readonly kind: "unavailable";
      readonly reason: "runtime" | "identity";
      readonly recorded: ReadonlyArray<EngineIdentity>;
      readonly foreign: ReadonlyArray<RecordedEngineHolding>;
    };

/**
 * A failed classification read is unknown, never observed: another engine may hold the root, so a
 * sweep must not treat this provider's silence as absence.
 */
export const unclassifiedRecordEvidence: RootRecordEvidence = {
  kind: "unavailable",
  reason: "runtime",
  recorded: [],
  foreign: [],
};

export interface EngineRecordsObservation {
  readonly snapshots: ReadonlyArray<ProviderRuntimeSnapshot>;
  /** Classifies one provider's records for one root. Reads inventory files; never a runtime. */
  readonly placement: (
    providerId: ProviderId,
    root: AbsolutePath,
  ) => Effect.Effect<RootRecordEvidence, ProviderError | NoProviderInstalledError>;
}

/** A foreign group this run dropped, so its resources are no longer claimed as removed. */
export interface ForgottenEngineRecords {
  readonly engine: EngineIdentity | undefined;
  readonly resources: ReadonlyArray<string>;
}

export interface ForgetEngineRecordsInput {
  readonly providerId: ProviderId;
  readonly root: AbsolutePath;
  readonly appIds: ReadonlyArray<AppId>;
  readonly current: EngineIdentity | undefined;
  readonly binding: "legacy" | "exact";
}

export interface EngineRecordsShape {
  readonly groups: (
    providerId: ProviderId,
    root: AbsolutePath,
  ) => Effect.Effect<ReadonlyArray<InventoryGroup> | undefined, ProviderError | NoProviderInstalledError>;
  readonly forget: (
    input: ForgetEngineRecordsInput,
  ) => Effect.Effect<ReadonlyArray<ForgottenEngineRecords>, ProviderError | NoProviderInstalledError>;
  readonly observe: Effect.Effect<
    EngineRecordsObservation,
    AppResolveError | ProviderError | NoProviderInstalledError
  >;
}

export class EngineRecords extends Context.Service<EngineRecords, EngineRecordsShape>()(
  "@lando/engine/EngineRecords",
) {}

/**
 * Returns a bootstrap graph unchanged. It names the record classifier in the graph's declared
 * type, so a consumer of the engine's registry layer keeps that name in its own declarations.
 */
export const suppliesEngineRecords = <A, E, R>(layer: Layer.Layer<A, E, R>): Layer.Layer<A, E, R> => layer;

/**
 * The one rule every sweep uses: an attributed record that names another engine makes this
 * engine's silence is not evidence of absence. Both record kinds match by fingerprint because
 * two engines can take turns behind one socket path.
 */
export const rootRecordEvidence = (input: {
  readonly root: AbsolutePath;
  readonly runtimeObserved: boolean;
  readonly current: EngineIdentity | undefined;
  readonly requiresStorageMarker?: boolean;
  readonly plans: ReadonlyArray<{
    readonly identity?: AppPlanBase["identity"];
    readonly engineIdentity?: EngineIdentity;
  }>;
  readonly groups: ReadonlyArray<InventoryGroup>;
}): RootRecordEvidence => {
  const { root, runtimeObserved, current, plans, groups } = input;
  const planHoldings = plans.flatMap((plan): RecordedEngineHolding[] =>
    plan.engineIdentity === undefined
      ? []
      : [{ engine: plan.engineIdentity, kind: "applied-plan", appRoots: [root] }],
  );
  const groupHoldings = groups.flatMap((group): RecordedEngineHolding[] =>
    group.engine === undefined ? [] : [{ engine: group.engine, kind: "inventory", appRoots: [root] }],
  );
  const holdings = [...planHoldings, ...groupHoldings];
  const recorded = [
    ...new Map(
      holdings.map((entry): [string, EngineIdentity] => [entry.engine.fingerprint, entry.engine]),
    ).values(),
  ];
  if (!runtimeObserved) return { kind: "unavailable", reason: "runtime", recorded, foreign: [] };
  if (current === undefined)
    return recorded.length === 0 && !input.requiresStorageMarker
      ? { kind: "observed", foreign: [] }
      : { kind: "unavailable", reason: "identity", recorded, foreign: [] };
  const matches = (engine: EngineIdentity) => engine.fingerprint === current.fingerprint;
  const foreign = holdings.filter((entry) => !matches(entry.engine));
  const matchesConnected = holdings.some((entry) => matches(entry.engine));
  const [first] = foreign;
  if (!matchesConnected && first !== undefined)
    return { kind: "foreign", recorded: first.engine, current, foreign };
  if (
    input.requiresStorageMarker &&
    (plans.some((plan) => plan.engineIdentity === undefined) ||
      groups.some((group) => group.engine === undefined))
  )
    return { kind: "unavailable", reason: "identity", recorded, foreign };
  return { kind: "observed", foreign };
};

export const makeEngineRecords = (input: {
  readonly providers: Effect.Effect<
    ReadonlyArray<AppliedStateProvider>,
    ProviderError | NoProviderInstalledError
  >;
  readonly observeProviders: Effect.Effect<
    ReadonlyArray<ProviderRuntimeSnapshot>,
    AppResolveError | ProviderError | NoProviderInstalledError
  >;
}) => {
  const groups = Effect.fn("EngineRecords.groups")(function* (providerId: ProviderId, root: AbsolutePath) {
    const provider = (yield* input.providers).find((candidate) => candidate.id === providerId);
    return yield* provider?.ownershipGroups?.(root) ?? Effect.succeed(undefined);
  });
  const observe = input.observeProviders.pipe(
    Effect.map(
      (snapshots): EngineRecordsObservation => ({
        snapshots,
        placement: Effect.fnUntraced(function* (providerId: ProviderId, root: AbsolutePath) {
          const provider = (yield* input.providers).find((candidate) => candidate.id === providerId);
          if (provider === undefined) return { kind: "observed", foreign: [] } as const;
          const snapshot = snapshots.find((entry) => entry.providerId === providerId);
          const runtimeObserved = snapshot?.runtimeObservation.state === "running";
          // An engine that does not answer has no identity to read. Its records alone classify the root.
          const current = runtimeObserved
            ? yield* provider.readEngineIdentity ?? Effect.succeed(undefined)
            : undefined;
          return rootRecordEvidence({
            root,
            runtimeObserved,
            current,
            requiresStorageMarker:
              runtimeObserved && (yield* provider.requiresStorageMarker ?? Effect.succeed(false)),
            plans: (snapshot?.appliedPlans ?? []).filter(
              (plan) => plan.identity?.appRoot === root && plan.provider === providerId,
            ),
            groups: (yield* provider.ownershipGroups?.(root) ?? Effect.succeed(undefined)) ?? [],
          });
        }),
      }),
    ),
  );
  const forget = Effect.fn("EngineRecords.forget")(function* (request: ForgetEngineRecordsInput) {
    const provider = (yield* input.providers).find((candidate) => candidate.id === request.providerId);
    return yield* provider?.forgetForeignRecords?.(
      request.root,
      request.appIds,
      request.current,
      request.binding,
    ) ?? Effect.succeed([]);
  });
  return EngineRecords.of({ groups, forget, observe });
};
