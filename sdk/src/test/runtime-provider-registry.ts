import { type Context, Effect } from "effect";
import type {
  AppResolveError,
  AppliedStateVersionError,
  NoProviderInstalledError,
  ProviderUnavailableError,
} from "../errors/index.ts";
import type {
  AbsolutePath,
  AppCoordinate,
  AppPlanBase,
  AppRef,
  AppliedAppPlan,
  AppliedStateInventory,
  EngineIdentity,
  ProviderId,
} from "../schema/index.ts";
import { appliedPlanKey, appliedPlanRecord } from "../schema/index.ts";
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

type ResolvePlan = (
  root: AbsolutePath,
  app?: Pick<AppRef, "kind" | "id">,
  lookup?: AppliedPlanLookup,
) => Effect.Effect<AppliedStateSource | undefined, ResolveErrors>;

type ResolveEvidence = (
  root: AbsolutePath,
  app?: Pick<AppRef, "kind" | "id">,
) => Effect.Effect<AppliedTeardownSource, ResolveErrors>;

export type AppliedStateFixture =
  | {
      readonly appliedState?: ResolveEvidence;
      readonly resolveAppliedPlan?: never;
      readonly resolveTeardownEvidence?: never;
      readonly divergent?: never;
    }
  | {
      readonly appliedState?: never;
      readonly resolveAppliedPlan: ResolvePlan;
      readonly resolveTeardownEvidence?: never;
      readonly divergent?: never;
    }
  | {
      readonly appliedState?: never;
      readonly resolveAppliedPlan?: never;
      readonly resolveTeardownEvidence: ResolveEvidence;
      readonly divergent?: never;
    }
  | {
      readonly appliedState?: never;
      readonly resolveAppliedPlan?: never;
      readonly resolveTeardownEvidence?: never;
      readonly divergent: {
        readonly resolveAppliedPlan: ResolvePlan;
        readonly resolveTeardownEvidence: ResolveEvidence;
      };
    };

/** Registry overrides whose applied state may be given as any plan shape a test holds. */
interface RegistryOverrides
  extends Omit<
    Partial<Registry>,
    | "appliedPlansFor"
    | "appliedStateInventory"
    | "readAppliedPlanStrict"
    | "resolveAppliedPlan"
    | "resolveTeardownEvidence"
    | "observeRuntime"
  > {
  /** Inherit an existing registry. A new fixture replaces both of its resolution methods. */
  readonly base?: Registry;
  readonly appliedPlansFor?: (
    root: AbsolutePath,
    options?: { readonly providerId?: ProviderId; readonly observe?: true; readonly app?: AppCoordinate },
  ) => Effect.Effect<ReadonlyArray<AppliedStateSource>, ListErrors>;
  readonly appliedStateInventory?: (
    providerId: ProviderId,
  ) => Effect.Effect<AppliedStateInventorySource, ListErrors>;
  readonly readAppliedPlanStrict?: (
    target: Parameters<Registry["readAppliedPlanStrict"]>[0],
  ) => Effect.Effect<AppliedStateSource | undefined, ListErrors>;
  readonly observeRuntime?: Effect.Effect<ReadonlyArray<ProviderRuntimeSnapshotSource>, ResolveErrors>;
}

export type TestRuntimeProviderRegistryOverrides = RegistryOverrides & AppliedStateFixture;

const appliedOnly = (plan: AppliedStateSource | undefined): AppliedAppPlan | undefined =>
  plan === undefined ? undefined : appliedPlanRecord(plan);

const appliedTeardown = (evidence: AppliedTeardownSource): AppliedTeardownEvidence =>
  evidence.kind === "applied" ? { ...evidence, plan: appliedPlanRecord(evidence.plan) } : evidence;

const appliedSnapshot = (snapshot: ProviderRuntimeSnapshotSource): ProviderRuntimeSnapshot => ({
  ...snapshot,
  appliedPlans: snapshot.appliedPlans.map(appliedPlanRecord),
});

/**
 * Supply `appliedState(root, app)` once for both lookups. Only applied evidence yields a plan.
 * A single resolver also supplies both answers (teardown uses an exact plan lookup). Use
 * `divergent` only when the test deliberately models different answers.
 * Strict reads default to the supplied inventory. Each registry owns its default provider.
 */
export const makeTestRuntimeProviderRegistry = ({
  base,
  appliedState,
  divergent,
  resolveAppliedPlan,
  resolveTeardownEvidence,
  ...overrides
}: TestRuntimeProviderRegistryOverrides = {}): Registry => {
  const plan = divergent?.resolveAppliedPlan ?? resolveAppliedPlan;
  const evidence = divergent?.resolveTeardownEvidence ?? appliedState ?? resolveTeardownEvidence;
  const inventory = overrides.appliedStateInventory;
  const appliedPlansFor = overrides.appliedPlansFor;
  const readAppliedPlanStrict = overrides.readAppliedPlanStrict;
  const observeRuntime = overrides.observeRuntime;
  const select =
    overrides.select ??
    base?.select ??
    (() => {
      const provider = Effect.succeed(makeTestRuntimeProvider());
      return () => provider;
    })();
  return RuntimeProviderRegistry.of({
    list: Effect.succeed([]),
    appliedPlansFor: () => Effect.succeed([]),
    appliedStateInventory: () => Effect.succeed({ plans: [], unreadable: [] }),
    ...base,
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
    readAppliedPlanStrict: (target) => {
      if (readAppliedPlanStrict) return readAppliedPlanStrict(target).pipe(Effect.map(appliedOnly));
      if (!inventory) return base?.readAppliedPlanStrict(target) ?? Effect.succeed(undefined);
      return inventory(target.provider).pipe(
        Effect.map(({ plans }) =>
          appliedOnly(
            plans.find(
              (plan) => appliedPlanKey(plan) === appliedPlanKey(target) && plan.provider === target.provider,
            ),
          ),
        ),
      );
    },
    resolveAppliedPlan: (root, app, lookup) => {
      if (plan) return plan(root, app, lookup).pipe(Effect.map(appliedOnly));
      if (!evidence) return base?.resolveAppliedPlan(root, app, lookup) ?? Effect.succeed(undefined);
      return evidence(root, app).pipe(
        Effect.map((state) => (state.kind === "applied" ? appliedPlanRecord(state.plan) : undefined)),
      );
    },
    resolveTeardownEvidence: (root, app) => {
      if (evidence) return evidence(root, app).pipe(Effect.map(appliedTeardown));
      if (!plan) return base?.resolveTeardownEvidence(root, app) ?? Effect.succeed({ kind: "absent" });
      return plan(root, app, "exact").pipe(
        Effect.map((value) =>
          value === undefined
            ? ({ kind: "absent" } as const)
            : { kind: "applied" as const, plan: appliedPlanRecord(value) },
        ),
      );
    },
    ...(observeRuntime === undefined
      ? {}
      : { observeRuntime: observeRuntime.pipe(Effect.map((rows) => rows.map(appliedSnapshot))) }),
    select,
  });
};
