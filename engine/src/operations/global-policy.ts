import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { AppliedStateVersionError, GlobalAppError, ToolingExecError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type ProviderId,
  ServiceConnection,
  ServiceRoute,
  ServiceState,
  isActiveRunStatus,
} from "@lando/sdk/schema";
import {
  ConfigService,
  FileSystem,
  GlobalAppService,
  RouterService,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { Effect, Option, Result, Schema } from "effect";

import { routerEnabled } from "../config/router-config.ts";
import {
  GlobalContributionStateSchema,
  GlobalDistResultSchema,
  type GlobalResolution,
  assertGlobalResolution,
  compileGlobalCandidate,
  prepareGlobalPolicy,
  readGlobalLandofile,
  readGlobalResolution,
  writeGlobalPolicy,
} from "../global-app/catalog.ts";
import {
  resolveGlobalPlacement,
  selectGlobalCreateProvider,
  withGlobalMutation,
} from "../global-app/placement.ts";
import { makeGlobalAppService } from "../global-app/service.ts";
import { routeOwnerFromPlan } from "../lifecycle/route-owner.ts";
import { republishRetainedRoutes, withdrawOwnerRoutes } from "../lifecycle/route-withdrawal.ts";
import { EngineRecords, unclassifiedRecordEvidence } from "../providers/engine-records.ts";
import { hostProviderId } from "../providers/host-provider.ts";
import { observeRuntime } from "../providers/runtime-observation.ts";
import { withReadOnlyLandofile } from "../services/landofile-live.ts";
import { canonicalMissingAppRoot } from "./app-mutation-lock.ts";
import {
  type ServiceAddressObservation,
  collectObservedConnections,
  observeService,
} from "./connection-collector.ts";
import { connectionActivity, serviceStateOf } from "./connection-state.ts";
import { activeGlobalConsumerAdmissions, withGlobalServiceAdmissionLocks } from "./global-ensure.ts";
import { resolveGlobalStopSelection, resolveGlobalTeardown } from "./global-lifecycle.ts";

export const GlobalReconciliationPending = Schema.Struct({
  phase: Schema.Literals(["evidence", "containers", "routes", "generation"]),
  services: Schema.Array(Schema.String),
  message: Schema.String,
});
export type GlobalReconciliationPending = typeof GlobalReconciliationPending.Type;

export const GlobalConsumerSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: Schema.Literals(["user", "scratch"]),
  root: Schema.String,
  provider: Schema.String,
  services: Schema.Array(Schema.String),
  globalServices: Schema.Array(Schema.String),
  routes: Schema.Array(Schema.String),
});

export const GlobalPolicyImpactSchema = Schema.Struct({
  desired: Schema.Literals(["enabled", "disabled", "unchanged"]),
  policyChanges: Schema.Boolean,
  contributions: Schema.Array(Schema.String),
  plugins: Schema.Array(Schema.String),
  dependencyBlockers: Schema.Array(Schema.String),
  consumers: Schema.Array(GlobalConsumerSchema),
  allowDisruption: Schema.Boolean,
  routes: Schema.Array(Schema.Struct({ service: Schema.String, hostname: Schema.String })),
  volumes: Schema.Literal("retained"),
  uncertainties: Schema.Array(Schema.String),
  appliedStateIssues: Schema.Array(AppliedStateVersionError).pipe(Schema.optionalKey),
  validationErrors: Schema.Array(Schema.String),
});

export const GlobalPolicyChangeResultSchema = Schema.Struct({
  dryRun: Schema.Boolean,
  impact: GlobalPolicyImpactSchema,
  operation: Schema.Literals(["enable", "disable", "reconcile"]),
  revision: Schema.Number,
  policySaved: Schema.Boolean,
  contributions: Schema.Array(Schema.String),
  plugins: Schema.Array(Schema.String),
  states: Schema.Array(GlobalContributionStateSchema),
  servicesRemoved: Schema.Array(Schema.String),
  dist: Schema.optionalKey(GlobalDistResultSchema),
  pending: Schema.Array(GlobalReconciliationPending),
});
export type GlobalPolicyChangeResult = typeof GlobalPolicyChangeResultSchema.Type;
export interface GlobalPolicyChangeOptions {
  readonly selectors?: ReadonlyArray<string>;
  readonly all?: boolean;
  readonly dryRun?: boolean;
  readonly allowDisruption?: boolean;
}

export const GlobalServiceListEntrySchema = GlobalContributionStateSchema;
export type GlobalServiceListEntry = typeof GlobalServiceListEntrySchema.Type;
export type GlobalServiceListState = GlobalServiceListEntry["state"];

export const GlobalListResultSchema = Schema.Struct({
  revision: Schema.Number,
  diagnostics: Schema.Array(Schema.String),
  services: Schema.Array(GlobalServiceListEntrySchema),
  retainedPolicies: Schema.Array(
    Schema.Struct({
      plugin: Schema.String,
      enabled: Schema.optionalKey(Schema.Boolean),
      contributions: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          enabled: Schema.optionalKey(Schema.Boolean),
          defaultEnabled: Schema.Boolean,
        }),
      ),
    }),
  ),
});
export type GlobalListResult = typeof GlobalListResultSchema.Type;

export interface GlobalStatusOptions {
  readonly services?: ReadonlyArray<string>;
}
export const GlobalStatusServiceSchema = Schema.Struct({
  app: Schema.String,
  service: Schema.String,
  api: Schema.Literal(4),
  type: Schema.String,
  provider: Schema.String,
  primary: Schema.Boolean,
  status: ServiceState,
  connections: Schema.Array(ServiceConnection),
  routes: Schema.Array(ServiceRoute),
  desired: Schema.Literals(["enabled", "disabled", "blocked", "unverified", "unmanaged", "unavailable"]),
  policy: Schema.optionalKey(GlobalContributionStateSchema),
  pending: Schema.Array(GlobalReconciliationPending),
});
export type GlobalStatusService = typeof GlobalStatusServiceSchema.Type;
export const GlobalStatusResultSchema = Schema.Struct({
  app: Schema.String,
  materialized: Schema.Boolean,
  revision: Schema.optionalKey(Schema.Number),
  policyState: Schema.Literals(["available", "unavailable"]),
  runtimeState: Schema.Literals(["available", "unavailable", "idle"]),
  services: Schema.Array(GlobalStatusServiceSchema),
  pending: Schema.Array(GlobalReconciliationPending),
  diagnostics: Schema.Array(Schema.String),
});
export type GlobalStatusResult = typeof GlobalStatusResultSchema.Type;

export const globalList = Effect.fn("GlobalList.list")(function* () {
  let resolution = yield* readGlobalResolution();
  const supplied = yield* Effect.serviceOption(GlobalAppService);
  const app = Option.isSome(supplied)
    ? supplied.value
    : makeGlobalAppService(yield* ConfigService, yield* FileSystem);
  const composition = yield* Effect.result(
    withReadOnlyLandofile(
      readGlobalLandofile({ resolution }).pipe(Effect.provideService(GlobalAppService, app)),
    ),
  );
  const diagnostics: string[] = [];
  if (composition._tag === "Success" && composition.success.materialized) {
    resolution = composition.success.resolution;
  } else if (composition._tag === "Failure") {
    diagnostics.push(
      `Authored configuration could not be validated: ${composition.failure.message} Contribution rows show saved policy and plugin defaults.`,
    );
  }
  for (const issue of resolution.errors) {
    diagnostics.push(
      `${issue.id}: ${issue.cause.message} ${issue.cause.remediation ?? "Repair the contribution or authored configuration."}`,
    );
  }
  const byPlugin = new Map<string, Set<string>>();
  for (const entry of resolution.entries) {
    const ids = byPlugin.get(entry.plugin) ?? new Set<string>();
    ids.add(entry.id);
    byPlugin.set(entry.plugin, ids);
  }
  const retainedPolicies = Object.entries(resolution.policy.plugins).flatMap(([plugin, policy]) => {
    const ids = byPlugin.get(plugin);
    const retained = Object.keys(policy.contributions).filter((id) => !ids?.has(id));
    if (ids !== undefined && retained.length === 0) return [];
    return [
      {
        plugin,
        ...(policy.enabled === undefined ? {} : { enabled: policy.enabled }),
        contributions: retained.sort().flatMap((id) => {
          const pref = policy.contributions[id];
          return pref === undefined ? [] : [{ id, ...pref }];
        }),
      },
    ];
  });
  return {
    revision: resolution.policy.revision,
    services: resolution.entries,
    retainedPolicies,
    diagnostics,
  } satisfies GlobalListResult;
});

const diagnostic = (summary: string, cause: unknown): string =>
  [summary, cause instanceof Error ? cause.message : undefined, causeRemediation(cause)]
    .filter(Boolean)
    .join(" ");

export const globalStatus = Effect.fn("GlobalApp.status")(function* (options: GlobalStatusOptions = {}) {
  const paths = yield* (yield* GlobalAppService).paths;
  const materialized = yield* (yield* FileSystem).exists(paths.distLandofile);
  const root = yield* canonicalMissingAppRoot(paths.root);
  const placement = yield* Effect.result(resolveGlobalPlacement());
  const plan = placement._tag === "Success" ? placement.success.plan : undefined;
  const providerId = plan?.provider ?? (yield* hostProviderId);
  const selected = yield* Effect.result((yield* RuntimeProviderRegistry).select(plan ?? providerId));
  const provider = selected._tag === "Success" ? selected.success : undefined;
  let resolution = yield* Effect.result(
    readGlobalResolution({
      providerId,
      ...(provider === undefined ? {} : { providerCapabilities: provider.capabilities }),
    }),
  );
  const composition =
    resolution._tag === "Success" && materialized
      ? yield* Effect.result(withReadOnlyLandofile(readGlobalLandofile({ resolution: resolution.success })))
      : undefined;
  if (composition?._tag === "Success" && composition.success.materialized) {
    resolution = Result.succeed(composition.success.resolution);
  }
  const diagnostics: string[] = [];
  if (placement._tag === "Failure")
    diagnostics.push(diagnostic("Applied global placement could not be read.", placement.failure));
  if (resolution._tag === "Failure")
    diagnostics.push(
      diagnostic("Saved global policy or contribution metadata could not be resolved.", resolution.failure),
    );
  if (selected._tag === "Failure")
    diagnostics.push(diagnostic("The global provider could not be selected.", selected.failure));
  if (composition?._tag === "Failure") {
    diagnostics.push(
      diagnostic(
        "Desired configuration could not be validated; contribution rows show saved policy and plugin defaults.",
        composition.failure,
      ),
    );
  }

  const availability =
    provider === undefined
      ? undefined
      : yield* Effect.result(
          observeRuntime(provider).pipe(
            Effect.flatMap((obs) =>
              obs.kind === "unavailable"
                ? obs.error === undefined
                  ? Effect.succeed(undefined)
                  : Effect.fail(obs.error)
                : Effect.succeed(obs.kind),
            ),
          ),
        );
  const online = availability?._tag === "Success" && availability.success === "running";
  const idle = availability?._tag === "Success" && availability.success === "idle";
  const records = yield* Effect.serviceOption(EngineRecords);
  const recorded =
    provider === undefined || Option.isNone(records)
      ? undefined
      : yield* records.value.observe.pipe(
          Effect.flatMap((obs) => obs.placement(providerId, AbsolutePath.make(root))),
          Effect.catch(() => Effect.succeed(unclassifiedRecordEvidence)),
        );
  const elsewhere = recorded !== undefined && recorded.kind !== "observed" ? recorded : undefined;
  if (elsewhere?.kind === "foreign") {
    diagnostics.push(
      `The global app's records belong to the engine at ${elsewhere.recorded.endpoint}; ${elsewhere.current.endpoint} is connected instead. Reconnect to ${elsewhere.recorded.endpoint} and retry.`,
    );
  } else if (elsewhere?.kind === "unavailable") {
    diagnostics.push(
      "The global app's recorded engine could not be verified, so its resource state is unknown.",
    );
  }

  const appId = plan?.id ?? AppId.make("global");
  const observed =
    provider === undefined || !online || elsewhere !== undefined
      ? undefined
      : yield* Effect.result(provider.list({ app: appId, includeUnplanned: true }));
  const rows = observed?._tag === "Success" ? observed.success : [];
  const owned = rows.filter((s) => s.app === appId && s.appRoot === root && s.providerId === providerId);
  const uncertain = rows.filter(
    (s) =>
      s.app === appId &&
      (s.appRoot === undefined || s.providerId === undefined) &&
      (s.appRoot === undefined || s.appRoot === root) &&
      (s.providerId === undefined || s.providerId === providerId),
  );
  if (uncertain.length > 0) {
    diagnostics.push(
      "Some global runtime observations have incomplete ownership metadata; their resource state is unknown.",
    );
  }
  if (!idle && elsewhere === undefined && observed?._tag !== "Success") {
    diagnostics.push(
      diagnostic(
        "The global runtime could not be observed; resource state is unknown.",
        observed?._tag === "Failure"
          ? observed.failure
          : availability?._tag === "Failure"
            ? availability.failure
            : undefined,
      ),
    );
  }

  const entries = resolution._tag === "Success" ? resolution.success.entries : [];
  const names = new Set([
    ...entries.map((e) => e.id),
    ...Object.values(plan?.services ?? {}).map((s) => String(s.name)),
    ...owned.map((s) => String(s.service)),
    ...uncertain.map((s) => String(s.service)),
  ]);
  const missing = options.services?.find((name) => !names.has(name));
  if (missing !== undefined) {
    const avail = [...names].sort().join(", ") || "none";
    return yield* Effect.fail(
      new ToolingExecError({
        message: `Unknown global service: ${missing}; available: ${avail}.`,
        tool: "meta:global:status",
        remediation: `Select a catalog or observed service: ${avail}.`,
      }),
    );
  }

  const selectedNames = new Set(options.services?.length ? options.services : names);
  const fallbackStatus = (name: string) => {
    const rt = owned.find((s) => s.service === name);
    if (rt !== undefined) return serviceStateOf(rt);
    return (idle || observed?._tag === "Success") && !uncertain.some((s) => s.service === name)
      ? ("stopped" as const)
      : ("unknown" as const);
  };
  const observations: ServiceAddressObservation[] = [];
  const statuses = new Map<string, typeof ServiceState.Type>();
  for (const service of Object.values(plan?.services ?? {})) {
    const name = String(service.name);
    if (!selectedNames.has(name)) continue;
    const inspection =
      provider === undefined || plan === undefined || !owned.some((rt) => rt.service === service.name)
        ? undefined
        : yield* Effect.result(provider.inspect({ app: plan.id, service: service.name, plan }));
    if (inspection?._tag === "Success" && plan !== undefined) {
      const row = observeService(plan, inspection.success);
      observations.push(row);
      statuses.set(name, row.state);
    } else {
      const st = fallbackStatus(name);
      statuses.set(name, st);
      observations.push({ name, state: connectionActivity(st) === "inactive" ? st : "unknown" });
    }
  }
  const connections = plan === undefined ? [] : yield* collectObservedConnections(plan, observations);
  const services: GlobalStatusService[] = [...selectedNames].sort().map((name) => {
    const policy = entries.find((e) => e.id === name);
    const applied = Object.values(plan?.services ?? {}).find((s) => s.name === name);
    const collected = connections.find((r) => r.name === name);
    return {
      app: "global",
      service: name,
      api: 4,
      type:
        applied?.type ??
        (resolution._tag === "Success" ? resolution.success.services[name]?.type : undefined) ??
        "unknown",
      provider: String(applied?.provider ?? providerId),
      primary: applied !== undefined && name === plan?.primaryService,
      status: statuses.get(name) ?? fallbackStatus(name),
      connections: collected?.connections ?? [],
      routes: collected?.routes ?? [],
      desired: policy?.state ?? (resolution._tag === "Success" ? "unmanaged" : "unavailable"),
      ...(policy === undefined ? {} : { policy }),
      pending: [],
    };
  });
  return {
    app: "global",
    materialized,
    ...(resolution._tag === "Success" ? { revision: resolution.success.policy.revision } : {}),
    policyState: resolution._tag === "Success" ? ("available" as const) : ("unavailable" as const),
    runtimeState: idle
      ? ("idle" as const)
      : observed?._tag === "Success"
        ? ("available" as const)
        : ("unavailable" as const),
    services,
    pending: [],
    diagnostics,
  } satisfies GlobalStatusResult;
});

const updateRoutesAfterDisable = (
  plan: Parameters<typeof routeOwnerFromPlan>[0],
  retainedRoutes: Parameters<typeof republishRetainedRoutes>[0],
  appliedIds: ReadonlyArray<string>,
) => {
  const owner = routeOwnerFromPlan(plan);
  return retainedRoutes.length > 0
    ? republishRetainedRoutes(retainedRoutes, owner, appliedIds)
    : Effect.asVoid(withdrawOwnerRoutes(owner));
};

type GlobalConsumer = typeof GlobalConsumerSchema.Type;

const planRequiredGlobalIds = (
  plan: AppPlan,
  selected: ReadonlySet<string>,
  defaultRouterId: string | undefined,
): { readonly globalServices: ReadonlyArray<string>; readonly routes: ReadonlyArray<string> } => {
  const required = new Set<string>();
  for (const id of plan.requires?.globalServices ?? []) {
    if (selected.has(id)) required.add(id);
  }
  const routed = routerEnabled(plan) && plan.routes.length > 0;
  const routerId = plan.router?.id ?? defaultRouterId;
  const usesSelectedRouter = routed && routerId !== undefined && selected.has(routerId);
  if (usesSelectedRouter) required.add(routerId);
  return {
    globalServices: [...required].sort(),
    routes: usesSelectedRouter ? [...new Set(plan.routes.map((r) => r.hostname))].sort() : [],
  };
};

const inspectActiveGlobalConsumers = Effect.fn("GlobalPolicy.inspectConsumers")(function* (
  selectedIds: ReadonlyArray<string>,
  fallbackProviderId: ProviderId,
) {
  const byKey = new Map<string, GlobalConsumer>();
  const uncertainties: string[] = [];
  const appliedStateIssues: AppliedStateVersionError[] = [];
  const activeReservations: string[] = [];
  if (selectedIds.length === 0) {
    return {
      consumers: [] as ReadonlyArray<GlobalConsumer>,
      uncertainties,
      appliedStateIssues,
      activeReservations,
    };
  }

  const selected = new Set(selectedIds);
  const router = yield* Effect.serviceOption(RouterService);
  const defaultRouterId = Option.isSome(router) ? router.value.id : undefined;
  const addConsumer = (next: GlobalConsumer) => {
    const key = `${next.provider}\0${next.id}\0${next.root}`;
    const prev = byKey.get(key);
    if (prev === undefined) {
      byKey.set(key, next);
      return;
    }
    byKey.set(key, {
      ...prev,
      services: [...new Set([...prev.services, ...next.services])].sort(),
      globalServices: [...new Set([...prev.globalServices, ...next.globalServices])].sort(),
      routes: [...new Set([...prev.routes, ...next.routes])].sort(),
    });
  };

  for (const admission of activeGlobalConsumerAdmissions()) {
    const matched = admission.globalServices.filter((id) => selected.has(id));
    if (matched.length === 0) continue;
    addConsumer({ ...admission, globalServices: matched });
    const note = `Active app activation for ${admission.name} (${admission.root}) reserves ${matched.join(", ")}.`;
    activeReservations.push(note);
    uncertainties.push(note);
  }

  const registry = yield* RuntimeProviderRegistry;
  const listed = yield* Effect.result(registry.list);
  const providerIds =
    listed._tag === "Success" && listed.success.length > 0 ? listed.success : [fallbackProviderId];
  for (const pid of providerIds) {
    const inv = yield* Effect.result(registry.appliedStateInventory(pid));
    if (inv._tag === "Failure") {
      if (inv.failure._tag === "AppliedStateVersionError") appliedStateIssues.push(inv.failure);
      if (inv.failure._tag !== "NoProviderInstalledError") {
        uncertainties.push(
          diagnostic(`Applied state inventory for provider ${pid} could not be read.`, inv.failure),
        );
      }
      continue;
    }
    for (const issue of inv.success.unreadable) {
      uncertainties.push(`Provider ${pid} has unreadable applied state at ${issue.path} (${issue.reason}).`);
    }
    const candidates = inv.success.plans.flatMap((plan) => {
      if (plan.id === "global") return [];
      const req = planRequiredGlobalIds(plan, selected, defaultRouterId);
      return req.globalServices.length === 0 ? [] : [{ plan, ...req }];
    });
    if (candidates.length === 0) continue;

    const selectedProvider = yield* Effect.result(registry.select(pid));
    if (selectedProvider._tag === "Failure") {
      uncertainties.push(
        diagnostic(
          `Provider ${pid} could not be selected to verify active consumers (${candidates.map((c) => c.plan.name).join(", ")}).`,
          selectedProvider.failure,
        ),
      );
      continue;
    }
    const obs = yield* Effect.result(observeRuntime(selectedProvider.success));
    if (obs._tag === "Failure" || obs.success.kind === "unavailable") {
      const obsCause =
        obs._tag === "Failure"
          ? obs.failure
          : obs.success.kind === "unavailable"
            ? obs.success.error
            : undefined;
      uncertainties.push(
        diagnostic(
          `Provider ${pid} is unavailable; could not verify whether consumer app(s) (${candidates.map((c) => c.plan.name).join(", ")}) are running.`,
          obsCause,
        ),
      );
      continue;
    }
    if (obs.success.kind === "idle") continue;

    const rows = yield* Effect.result(selectedProvider.success.list({ includeUnplanned: true }));
    if (rows._tag === "Failure") {
      uncertainties.push(
        diagnostic(
          `Provider ${pid} runtime could not be listed to verify active consumers (${candidates.map((c) => c.plan.name).join(", ")}).`,
          rows.failure,
        ),
      );
      continue;
    }
    for (const { plan, globalServices, routes } of candidates) {
      const root = plan.identity?.appRoot ?? plan.root;
      const active = rows.success.filter(
        (r) =>
          isActiveRunStatus(r.status) &&
          r.app === plan.id &&
          (r.appRoot === undefined || r.appRoot === root) &&
          (r.providerId === undefined || r.providerId === plan.provider),
      );
      if (active.length === 0) continue;
      addConsumer({
        id: String(plan.id),
        name: plan.name,
        kind: Object.hasOwn(plan.extensions, "@lando/core/scratch") ? "scratch" : "user",
        root,
        provider: String(plan.provider),
        services: [...new Set(active.map((r) => String(r.service)))].sort(),
        globalServices,
        routes,
      });
    }
  }

  const consumers = [...byKey.values()].sort((a, b) =>
    `${a.name}\0${a.root}\0${a.id}`.localeCompare(`${b.name}\0${b.root}\0${b.id}`),
  );
  return { consumers, uncertainties, appliedStateIssues, activeReservations };
});

const stopAndCleanDisabled = Effect.fn("GlobalPolicy.cleanupDisabled")(function* (
  disabledIds: ReadonlyArray<string>,
  candidate: GlobalResolution,
) {
  if (disabledIds.length === 0) return [] as string[];
  const teardown = yield* Effect.result(resolveGlobalTeardown());
  if (teardown._tag === "Failure") {
    if (teardown.failure._tag === "NoProviderInstalledError") return [] as string[];
    return yield* Effect.fail(teardown.failure);
  }
  const resolved = teardown.success;
  const disabledSet = new Set(disabledIds);
  if (resolved.evidence.kind === "orphans") {
    const matching = resolved.evidence.groups.flatMap((g) =>
      g.services.filter((s) => disabledSet.has(String(s.service))),
    );
    if (matching.length === 0) return [] as string[];
    const removed: string[] = [];
    for (const row of matching) {
      const outcome = yield* resolved.provider.bringDownObserved(row, "remove");
      if (outcome.action === "removed") removed.push(String(row.service));
    }
    return removed;
  }
  if (resolved.evidence.kind !== "applied") return [] as string[];
  const plan = resolved.evidence.plan;
  const appliedIds = disabledIds.filter((id) => Object.hasOwn(plan.services, id));
  if (appliedIds.length === 0) return [] as string[];

  const availability = yield* Effect.result(observeRuntime(resolved.provider));
  const removed: string[] = [];
  if (availability._tag === "Success" && availability.success.kind === "running") {
    const selection = yield* resolveGlobalStopSelection(resolved, appliedIds, { resolution: candidate });
    for (const row of selection.services) {
      const outcome = yield* resolved.provider.bringDownObserved(row, "remove");
      if (outcome.action === "removed") removed.push(String(row.service));
    }
    if (selection.routes !== undefined) {
      yield* updateRoutesAfterDisable(plan, selection.routes, appliedIds);
    }
    return removed;
  }
  if (plan.routes.some((r) => disabledSet.has(String(r.service)))) {
    yield* updateRoutesAfterDisable(
      plan,
      plan.routes.filter((r) => !disabledSet.has(String(r.service))),
      appliedIds,
    );
  }
  if (availability._tag === "Success" && availability.success.kind === "idle") {
    return removed;
  }
  const availabilityCause =
    availability._tag === "Failure"
      ? availability.failure
      : availability.success.kind === "unavailable"
        ? availability.success.error
        : undefined;
  return yield* Effect.fail(
    new GlobalAppError({
      operation: "disable",
      message: `The applied global provider is unavailable; disabled service containers could not be verified or removed: ${appliedIds.join(", ")}.`,
      remediation:
        "Start the runtime provider and run `lando global:reconcile` to finish removing the disabled services.",
      ...(availabilityCause === undefined ? {} : { cause: availabilityCause }),
    }),
  );
});

const changePolicy = Effect.fn("GlobalPolicy.change")(function* (
  operation: GlobalPolicyChangeResult["operation"],
  options: GlobalPolicyChangeOptions = {},
) {
  const runtime = yield* Effect.result(selectGlobalCreateProvider());
  if (runtime._tag === "Failure" && runtime.failure._tag === "AppPlacementError") {
    return yield* Effect.fail(runtime.failure);
  }
  const capOptions =
    runtime._tag === "Success"
      ? {
          providerId: runtime.success.providerId,
          providerCapabilities: runtime.success.provider.capabilities,
        }
      : {};
  const current = yield* readGlobalResolution(capOptions);
  const prepared = yield* prepareGlobalPolicy(
    current.policy,
    current.contributions,
    operation === "reconcile"
      ? undefined
      : {
          selectors: options.selectors ?? [],
          ...(options.all === undefined ? {} : { all: options.all }),
          enabled: operation === "enable",
        },
  );
  const candidate = prepared.changed
    ? yield* readGlobalResolution({ ...capOptions, policy: prepared.policy })
    : current;
  const providerId = runtime._tag === "Success" ? runtime.success.providerId : yield* hostProviderId;
  const ids =
    operation === "reconcile"
      ? candidate.entries
          .filter((e) => !e.enabled)
          .map((e) => e.id)
          .sort()
      : prepared.ids;
  const selected = new Set(ids);
  const placement = yield* Effect.result(resolveGlobalPlacement());
  const applied = placement._tag === "Success" ? placement.success.plan : undefined;

  const compiled = yield* Effect.result(
    compileGlobalCandidate(candidate, providerId, undefined, {
      deferDependencyErrors: operation !== "enable",
    }),
  );
  const effectiveCandidate = compiled._tag === "Success" ? compiled.success.resolution : candidate;
  const blockers =
    operation === "enable"
      ? []
      : effectiveCandidate.entries
          .filter((e) => e.enabled && !selected.has(e.id) && e.requiredServices.some((d) => selected.has(d)))
          .map((e) => e.id)
          .sort();
  const validation = yield* Effect.result(
    Effect.gen(function* () {
      yield* assertGlobalResolution(candidate, operation === "enable" ? ids : undefined, {
        directOnly: true,
      });
      if (compiled._tag === "Failure") return yield* Effect.fail(compiled.failure);
      if (compiled.success.dependencyError !== undefined)
        return yield* Effect.fail(compiled.success.dependencyError);
      return compiled.success;
    }),
  );

  const consumerCheckIds =
    operation === "enable"
      ? []
      : operation === "reconcile" && applied !== undefined
        ? ids.filter((id) => Object.hasOwn(applied.services, id))
        : ids;
  const consumerImpact = yield* inspectActiveGlobalConsumers(consumerCheckIds, providerId);

  const impact: typeof GlobalPolicyImpactSchema.Type = {
    desired: operation === "enable" ? "enabled" : operation === "disable" ? "disabled" : "unchanged",
    policyChanges: prepared.changed,
    contributions: ids,
    plugins: prepared.plugins,
    dependencyBlockers: blockers,
    consumers: consumerImpact.consumers,
    allowDisruption: options.allowDisruption === true,
    routes: (applied?.routes ?? [])
      .filter((r) => selected.has(String(r.service)))
      .map((r) => ({ service: String(r.service), hostname: r.hostname })),
    volumes: "retained",
    uncertainties: consumerImpact.uncertainties,
    ...(consumerImpact.appliedStateIssues.length === 0
      ? {}
      : { appliedStateIssues: consumerImpact.appliedStateIssues }),
    validationErrors: validation._tag === "Failure" ? [validation.failure.message] : [],
  };
  const states = effectiveCandidate.entries.filter((e) => selected.has(e.id));

  if (options.dryRun) {
    const dryRunResult: GlobalPolicyChangeResult = {
      dryRun: true,
      impact,
      operation,
      revision: current.policy.revision,
      policySaved: false,
      contributions: ids,
      plugins: prepared.plugins,
      states,
      servicesRemoved: [],
      pending: [],
    };
    return dryRunResult;
  }

  if (blockers.length > 0) {
    return yield* Effect.fail(
      new GlobalAppError({
        operation: "disable",
        message: `Global services still require the selected contribution: ${blockers.join(", ")}.`,
        remediation:
          "Select the dependent contributions as well, choose their owning plugin, or remove the authored dependency before disabling its service.",
      }),
    );
  }
  if (consumerImpact.activeReservations.length > 0) {
    return yield* Effect.fail(
      new GlobalAppError({
        operation,
        message: consumerImpact.activeReservations.join(" "),
        remediation: "Wait for the active application activation to finish, then retry.",
      }),
    );
  }
  if (
    operation !== "enable" &&
    !options.allowDisruption &&
    (consumerImpact.consumers.length > 0 || consumerImpact.uncertainties.length > 0)
  ) {
    const reasons = [
      ...(consumerImpact.consumers.length === 0
        ? []
        : [
            `Active consumer app(s) use the selected global service(s): ${consumerImpact.consumers
              .map((c) => `${c.name} (${c.globalServices.join(", ")})`)
              .join(", ")}.`,
          ]),
      ...consumerImpact.uncertainties,
    ];
    return yield* Effect.fail(
      new GlobalAppError({
        operation,
        message: reasons.join(" "),
        remediation: "Stop the active consumer application(s) or re-run with `--allow-disruption`.",
      }),
    );
  }
  if (operation === "enable" && validation._tag === "Failure") return yield* Effect.fail(validation.failure);

  const commitChange = Effect.gen(function* () {
    const savedPolicy = prepared.changed
      ? yield* writeGlobalPolicy(prepared.policy, current.policy.revision)
      : current.policy;
    const servicesRemoved =
      operation === "enable" ? [] : yield* stopAndCleanDisabled(ids, effectiveCandidate);
    if (validation._tag === "Failure") return yield* Effect.fail(validation.failure);

    const globalApp = yield* GlobalAppService;
    const dist = yield* globalApp.regenerateDist({
      services: candidate.composableServices,
      content: validation.success.content,
    });
    yield* globalApp.ensureUserLandofile;
    yield* validation.success.publishIncludes;

    return {
      dryRun: false,
      impact,
      operation,
      revision: savedPolicy.revision,
      policySaved: true,
      contributions: ids,
      plugins: prepared.plugins,
      states,
      servicesRemoved,
      dist,
      pending: [],
    } satisfies GlobalPolicyChangeResult;
  });

  if (operation === "enable" || ids.length === 0) return yield* commitChange;

  const lockedExit = yield* withGlobalServiceAdmissionLocks(ids, "exclusive", Effect.exit(commitChange), {
    timeoutMs: 0,
    resource: `global service ${operation} (${ids.join(", ")})`,
  }).pipe(
    mapFailures(
      (cause) =>
        new GlobalAppError({
          operation,
          message: `An active application activation currently reserves one or more selected global services (${ids.join(", ")}).`,
          remediation: "Wait for the active application activation to finish, then retry.",
          cause,
        }),
    ),
  );
  return yield* lockedExit;
});

const wrapPolicy = <A, E, R>(effect: Effect.Effect<A, E, R>, options: { readonly dryRun?: boolean } = {}) =>
  options.dryRun ? withReadOnlyLandofile(effect) : withGlobalMutation(effect);

export const globalEnable = Effect.fn("GlobalPolicy.enable")(
  (options: GlobalPolicyChangeOptions = {}) => changePolicy("enable", options),
  wrapPolicy,
);
export const globalDisable = Effect.fn("GlobalPolicy.disable")(
  (options: GlobalPolicyChangeOptions = {}) => changePolicy("disable", options),
  wrapPolicy,
);
export const globalReconcile = Effect.fn("GlobalPolicy.reconcile")(
  (options: Pick<GlobalPolicyChangeOptions, "dryRun" | "allowDisruption"> = {}) =>
    changePolicy("reconcile", options),
  wrapPolicy,
);
