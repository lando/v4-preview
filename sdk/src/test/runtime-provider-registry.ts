import { type Context, Effect } from "effect";
import type {
  AppResolveError,
  AppliedStateVersionError,
  NoProviderInstalledError,
  ProviderUnavailableError,
} from "../errors/index.ts";
import type {
  AbsolutePath,
  AppId,
  AppPlanBase,
  AppRef,
  AppliedAppPlan,
  AppliedStateInventory,
  EngineIdentity,
  ProviderId,
} from "../schema/index.ts";
import { appliedPlanRecord } from "../schema/index.ts";
import {
  type AppliedPlanLookup,
  type AppliedTeardownEvidence,
  type ProviderError,
  type ProviderRuntimeSnapshot,
  RuntimeProviderRegistry,
} from "../services/provider.ts";
import { makeTestRuntimeProvider } from "./provider-data-plane.ts";

type Registry = Context.Service.Shape<typeof RuntimeProviderRegistry>;

type ListErrors = ProviderUnavailableError | AppliedStateVersionError | NoProviderInstalledError;
type ResolveErrors = AppResolveError | ProviderError | NoProviderInstalledError;

/**
 * Applied state a test may model with any plan it already holds. The double records the
 * applied view of it, which is what a provider keeps, so one fixture can serve a test
 * that drives both a desired plan and the state a provider stored.
 */
export type AppliedStateSource = AppPlanBase & { readonly engineIdentity?: EngineIdentity };

export type AppliedStateInventorySource = Omit<AppliedStateInventory, "plans"> & {
  readonly plans: ReadonlyArray<AppliedStateSource>;
};

export type AppliedTeardownSource =
  | (Omit<Extract<AppliedTeardownEvidence, { readonly kind: "applied" }>, "plan"> & {
      readonly plan: AppliedStateSource;
    })
  | Exclude<AppliedTeardownEvidence, { readonly kind: "applied" }>;

export type ProviderRuntimeSnapshotSource = Omit<ProviderRuntimeSnapshot, "appliedPlans"> & {
  readonly appliedPlans: ReadonlyArray<AppliedStateSource>;
};

/** Registry overrides whose applied state may be given as any plan shape a test holds. */
export interface TestRuntimeProviderRegistryOverrides
  extends Omit<
    Partial<Registry>,
    | "appliedPlansFor"
    | "appliedStateInventory"
    | "readAppliedPlanStrict"
    | "resolveAppliedPlan"
    | "resolveTeardownEvidence"
    | "observeRuntime"
  > {
  readonly appliedPlansFor?: (
    root: AbsolutePath,
    options?: { readonly providerId?: ProviderId; readonly observe?: true; readonly appId?: AppId },
  ) => Effect.Effect<ReadonlyArray<AppliedStateSource>, ListErrors>;
  readonly appliedStateInventory?: (
    providerId: ProviderId,
  ) => Effect.Effect<AppliedStateInventorySource, ListErrors>;
  readonly readAppliedPlanStrict?: (
    target: Pick<AppPlanBase, "id" | "provider">,
  ) => Effect.Effect<AppliedStateSource | undefined, ListErrors>;
  readonly resolveAppliedPlan?: (
    root: AbsolutePath,
    app?: Pick<AppRef, "kind" | "id">,
    lookup?: AppliedPlanLookup,
  ) => Effect.Effect<AppliedStateSource | undefined, ResolveErrors>;
  readonly resolveTeardownEvidence?: (
    root: AbsolutePath,
    app?: Pick<AppRef, "kind" | "id">,
  ) => Effect.Effect<AppliedTeardownSource, ResolveErrors>;
  readonly observeRuntime?: Effect.Effect<ReadonlyArray<ProviderRuntimeSnapshotSource>, ResolveErrors>;
}

const appliedOnly = (plan: AppliedStateSource | undefined): AppliedAppPlan | undefined =>
  plan === undefined ? undefined : appliedPlanRecord(plan);

const appliedTeardown = (evidence: AppliedTeardownSource): AppliedTeardownEvidence =>
  evidence.kind === "applied" ? { ...evidence, plan: appliedPlanRecord(evidence.plan) } : evidence;

const appliedSnapshot = (snapshot: ProviderRuntimeSnapshotSource): ProviderRuntimeSnapshot => ({
  ...snapshot,
  appliedPlans: snapshot.appliedPlans.map(appliedPlanRecord),
});

/**
 * Models an empty host with a provider local to this registry. Override the registry members your test
 * exercises. When a test supplies only `appliedStateInventory`, the targeted strict read answers from
 * that inventory so the two views of applied state cannot disagree. When a test supplies only
 * `resolveTeardownEvidence`, `resolveAppliedPlan` answers from that evidence; when it supplies only
 * `resolveAppliedPlan`, `resolveTeardownEvidence` answers from that plan. Passing both overrides is
 * the caller asserting a divergence between the two views. Applied-state overrides may hand any plan a
 * test holds; the double records its applied view, as a provider does.
 */
export const makeTestRuntimeProviderRegistry = (
  overrides: TestRuntimeProviderRegistryOverrides = {},
): Registry => {
  const inventory = overrides.appliedStateInventory;
  const appliedPlansFor = overrides.appliedPlansFor;
  const readAppliedPlanStrict = overrides.readAppliedPlanStrict;
  const resolveAppliedPlan = overrides.resolveAppliedPlan;
  const resolveTeardownEvidence = overrides.resolveTeardownEvidence;
  const observeRuntime = overrides.observeRuntime;
  const select =
    overrides.select ??
    (() => {
      const provider = Effect.succeed(makeTestRuntimeProvider());
      return () => provider;
    })();
  return RuntimeProviderRegistry.of({
    list: Effect.succeed([]),
    appliedPlansFor: () => Effect.succeed([]),
    resolveAppliedPlan: () => Effect.succeed(undefined),
    resolveTeardownEvidence: () => Effect.succeed({ kind: "absent" }),
    appliedStateInventory: () => Effect.succeed({ plans: [], unreadable: [] }),
    readAppliedPlanStrict:
      inventory === undefined
        ? () => Effect.succeed(undefined)
        : ({ id, provider }) =>
            inventory(provider).pipe(
              Effect.map(({ plans }) =>
                appliedOnly(plans.find((plan) => plan.id === id && plan.provider === provider)),
              ),
            ),
    ...overrides,
    ...(appliedPlansFor === undefined
      ? {}
      : {
          appliedPlansFor: (root: AbsolutePath, options?: Parameters<Registry["appliedPlansFor"]>[1]) =>
            appliedPlansFor(root, options).pipe(Effect.map((plans) => plans.map(appliedPlanRecord))),
        }),
    ...(inventory === undefined
      ? {}
      : {
          appliedStateInventory: (providerId: ProviderId) =>
            inventory(providerId).pipe(
              Effect.map(({ plans, ...rest }) => ({ ...rest, plans: plans.map(appliedPlanRecord) })),
            ),
        }),
    ...(readAppliedPlanStrict === undefined
      ? {}
      : {
          readAppliedPlanStrict: (target: Pick<AppPlanBase, "id" | "provider">) =>
            readAppliedPlanStrict(target).pipe(Effect.map(appliedOnly)),
        }),
    ...(resolveAppliedPlan === undefined
      ? resolveTeardownEvidence === undefined
        ? {}
        : {
            resolveAppliedPlan: (root: AbsolutePath, app?: Pick<AppRef, "kind" | "id">) =>
              resolveTeardownEvidence(root, app).pipe(
                Effect.map((evidence) =>
                  evidence.kind === "applied" ? appliedOnly(evidence.plan) : undefined,
                ),
              ),
          }
      : {
          resolveAppliedPlan: (
            root: AbsolutePath,
            app?: Pick<AppRef, "kind" | "id">,
            lookup?: AppliedPlanLookup,
          ) => resolveAppliedPlan(root, app, lookup).pipe(Effect.map(appliedOnly)),
        }),
    ...(resolveTeardownEvidence === undefined
      ? resolveAppliedPlan === undefined
        ? {}
        : {
            resolveTeardownEvidence: (root: AbsolutePath, app?: Pick<AppRef, "kind" | "id">) =>
              resolveAppliedPlan(root, app, "exact").pipe(
                Effect.map((plan) =>
                  plan === undefined
                    ? ({ kind: "absent" } as const)
                    : { kind: "applied" as const, plan: appliedPlanRecord(plan) },
                ),
              ),
          }
      : {
          resolveTeardownEvidence: (root: AbsolutePath, app?: Pick<AppRef, "kind" | "id">) =>
            resolveTeardownEvidence(root, app).pipe(Effect.map(appliedTeardown)),
        }),
    ...(observeRuntime === undefined
      ? {}
      : { observeRuntime: observeRuntime.pipe(Effect.map((rows) => rows.map(appliedSnapshot))) }),
    select,
  });
};
