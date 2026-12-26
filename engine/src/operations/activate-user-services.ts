import type { GpgAgentTransportError } from "@lando/sdk/errors";
import type { AppPlanBase, RouterConfig, ServiceName } from "@lando/sdk/schema";
import {
  BuildOrchestrator,
  EnvironmentValueResolver,
  EventService,
  RouterService,
  RuntimeProviderRegistry,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { Effect } from "effect";
import { type ActivationApply, applyActivation } from "../lifecycle/activation-apply.ts";
import { makeActivationCredentialWorker } from "../lifecycle/activation-credentials.ts";
import { lowerRouteUrls } from "../lifecycle/route-url-bindings.ts";
import { stampPreparedCertificates } from "../lifecycle/service-certificates.ts";
import { completeStartup } from "../lifecycle/startup-completion.ts";
import { verifyActiveVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { isGeneratedJob } from "../planner/dependency-environments.ts";
import { applyAndObserveServices } from "./apply-observe.ts";
import { publishApplyOutcomeNotices } from "./apply-outcome-notices.ts";
import { observeService } from "./connection-collector.ts";
import { verifyGlobalConsumerAdmission } from "./global-consumer-lease.ts";
import type { prepareAcceleratedStart } from "./prepare-accelerated-start.ts";
import { selectedAppliedRecord } from "./selected-relaunch-record.ts";
import { filteredPlan } from "./service-selection.ts";
import { warnStaleSecretFiles } from "./stale-secret-files.ts";
import { flushFileSyncSessions } from "./start-file-sync.ts";
import { withApplyProgress } from "./start-progress-phases.ts";
import type { ResetApplyOptions } from "./storage-reset-execution.ts";
import type { OpenData, PrepareUpgrade } from "./upgrade-restore-points.ts";

type Applied = Effect.Success<ReturnType<typeof applyActivation>>;
type Start = {
  readonly pendingStart: Effect.Success<ReturnType<typeof prepareAcceleratedStart>>["pendingStart"];
  readonly prepareUpgrade: PrepareUpgrade;
};
type Selected = { readonly readinessPlan: AppPlanBase; readonly record: AppPlanBase };
type Launch<E, R, RetireR> = Pick<
  ActivationApply<never, never>,
  "plan" | "provider" | "certificates" | "previousPlan" | "routeUrls" | "reconcile" | "environment" | "signal"
> & {
  readonly openData: OpenData;
  readonly waves: Waves;
  readonly prepareGpgHome: (applied: AppPlanBase) => Effect.Effect<void, GpgAgentTransportError>;
  readonly landofileRouter?: RouterConfig;
  readonly forceAppBuild?: boolean;
  readonly notices?: { readonly created: boolean };
} & (
    | (Start & {
        readonly policy: "user-start";
        readonly converge: Effect.Effect<readonly string[], E, R>;
        readonly retire: Effect.Effect<void, never, RetireR>;
      })
    | (Selected & Start & { readonly policy: "selected-start"; readonly reset?: ResetApplyOptions })
    | (Selected & { readonly policy: "selected" })
  );

type Waves = readonly (readonly ServiceName[])[];

/**
 * A kept consumer can leave a shared job idle. Its old exit is not this activation's
 * result: inspect it when a later consumer runs it, or at its last opportunity.
 */
const lastGeneratedJobWaves = (plan: AppPlanBase, waves: Waves): ReadonlyMap<ServiceName, number> => {
  const last = new Map<ServiceName, number>();
  if (waves.length > 1)
    for (const [index, names] of waves.entries())
      for (const name of names)
        for (const edge of plan.services[name]?.dependsOn ?? [])
          if (isGeneratedJob(plan.services[edge.service])) last.set(edge.service, index);
  return last;
};

/** A wave's services and the generated jobs they wait for that no earlier wave started. */
const releasedServices = (
  plan: AppPlanBase,
  names: readonly ServiceName[],
  jobs: ReadonlyMap<ServiceName, number>,
  started: Pick<ReadonlyMap<ServiceName, unknown>, "has">,
): ReadonlySet<ServiceName> => {
  const released = new Set(names);
  for (const name of names)
    for (const edge of plan.services[name]?.dependsOn ?? [])
      if (!started.has(edge.service) && jobs.has(edge.service)) released.add(edge.service);
  return released;
};

/** What an activation applies first. A later wave can need a file that this one's builds write. */
export const firstWavePlan = <P extends AppPlanBase>(plan: P, waves: Waves): P => {
  const [first] = waves;
  return first === undefined || waves.length === 1
    ? plan
    : filteredPlan(plan, [...releasedServices(plan, first, lastGeneratedJobWaves(plan, waves), new Map())]);
};

/** Only the applied prefix has new container intent. All prepared sync targets already exist. */
export const activateUserServices = Effect.fn("AppOperation.activateUserServices")(function* <
  E = never,
  R = never,
  RetireR = never,
>(input: Launch<E, R, RetireR>) {
  const { provider, plan, previousPlan, signal, routeUrls } = input;
  const events = yield* EventService;
  const builds = yield* BuildOrchestrator;
  const router = yield* RouterService;
  const readinessPlan = input.policy === "user-start" ? plan : input.readinessPlan;
  const reset = input.policy === "selected-start" ? input.reset : undefined;
  const pending = input.policy === "selected" ? undefined : input.pendingStart;
  const { waves } = input;
  const environment =
    input.environment ??
    (waves.length === 1 ? undefined : yield* (yield* EnvironmentValueResolver).openSession());
  const credentials =
    waves.length === 1 || environment === undefined
      ? undefined
      : yield* makeActivationCredentialWorker({
          plan: yield* Effect.fromResult(
            lowerRouteUrls(yield* stampPreparedCertificates(plan, input.certificates), routeUrls),
          ),
          provider,
          previousPlan,
          desiredPlan: readinessPlan,
          complete: input.policy === "user-start",
          session: environment,
        });
  const activationServices = Object.values(plan.services).map(({ name }) => name);
  // A whole-app start may have rotated file sync, which removes the record admission read.
  let prior =
    waves.length > 1 && input.policy === "user-start" && previousPlan !== undefined
      ? yield* (yield* RuntimeProviderRegistry).readAppliedPlanStrict(plan)
      : previousPlan;
  const initial = new Map<ServiceName, ServiceRuntimeInfo>();
  const credentialChanges: NonNullable<Applied["credentialChanges"]>[number][] = [];
  let outcomes: Applied["services"];
  let servicesRemoved: readonly string[] = [];
  const lastJobWave = lastGeneratedJobWaves(plan, waves);
  for (const [index, names] of waves.entries()) {
    const first = index === 0;
    const last = index === waves.length - 1;
    if (!first && signal?.aborted) return yield* Effect.interrupt;
    const released = releasedServices(plan, names, lastJobWave, initial);
    const wave = waves.length === 1 ? plan : filteredPlan(plan, [...released]);
    if (!first) {
      yield* flushFileSyncSessions(plan.fileSync.filter(({ session }) => initial.has(session.service)));
      yield* flushFileSyncSessions(wave.fileSync);
    }
    const services = Object.values(wave.services);
    const work = Effect.gen(function* () {
      if (first && input.policy !== "selected" && reset === undefined) {
        yield* verifyActiveVolumeCoordination(provider);
        if (input.policy === "user-start") servicesRemoved = yield* input.converge;
        if (pending !== undefined) yield* pending.advance("record-apply-intent");
      }
      if (first && input.policy === "user-start" && prior !== undefined)
        prior = {
          ...prior,
          services: Object.fromEntries(
            Object.entries(prior.services).filter(([name]) => Object.hasOwn(plan.services, name)),
          ),
        };
      const record = last
        ? input.policy === "user-start"
          ? plan
          : input.record
        : selectedAppliedRecord(readinessPlan, filteredPlan(plan, [...initial.keys(), ...released]), prior);
      const beforeApply =
        first && input.policy !== "selected" && reset === undefined
          ? verifyGlobalConsumerAdmission.pipe(Effect.andThen(input.prepareUpgrade))
          : verifyGlobalConsumerAdmission;
      return yield* applyAndObserveServices({
        apply: applyActivation({
          provider,
          plan: wave,
          previousPlan,
          certificates: input.certificates,
          routeUrls,
          reconcile: input.reconcile,
          ...(waves.length === 1 ? {} : { activationServices, credentials }),
          ...(first && !last && input.policy === "user-start" ? { recordBaseline: prior } : {}),
          ...(last && input.policy === "user-start" ? { complete: true } : {}),
          ...(waves.length === 1 && input.policy === "user-start"
            ? {}
            : {
                completionPlan: readinessPlan,
                recordedPlan: record,
              }),
          ...(environment === undefined ? {} : { environment }),
          ...(signal === undefined ? {} : { signal }),
          beforeApply,
          openData: input.openData,
          ...reset,
          ...(reset === undefined || pending === undefined
            ? {}
            : {
                applyJournal: {
                  recordIntent: first ? pending.advance("record-apply-intent") : Effect.void,
                  complete: last ? pending.complete : Effect.void,
                },
              }),
        }),
        ...(last && reset === undefined && pending !== undefined ? { afterApply: pending.complete } : {}),
        prepareGpgHome: input.prepareGpgHome(wave),
        ...(last && input.policy === "user-start" ? { beforeInspect: input.retire } : {}),
        provider,
        plan: readinessPlan,
        services: (applied) =>
          services.filter(
            (service) =>
              (lastJobWave.get(service.name) ?? index) <= index ||
              applied.services === undefined ||
              applied.services[service.name] !== undefined,
          ),
      });
    });
    const observed = yield* input.policy === "selected" && waves.length === 1
      ? work
      : withApplyProgress({
          events,
          plan,
          services,
          wave: index,
          work,
          rows: (result) => result.inspected.map((runtime) => observeService(readinessPlan, runtime)),
        });
    const { applied } = observed;
    for (const [name, runtime] of observed.initial) initial.set(name, runtime);
    if (applied.services !== undefined) {
      const merged = { ...outcomes };
      for (const [name, change] of Object.entries(applied.services))
        if (merged[name] === undefined || merged[name]?.action === "kept") merged[name] = change;
      outcomes = merged;
    }
    credentialChanges.push(...(applied.credentialChanges ?? []));
    if (input.notices !== undefined)
      yield* publishApplyOutcomeNotices(
        events,
        applied.services,
        last && input.notices.created ? outcomes : undefined,
      );
    yield* warnStaleSecretFiles({ provider, plan: wave, changes: applied.services, environment });
    const completion = {
      ...(input.policy === "user-start"
        ? { policy: input.policy }
        : {
            policy: input.policy,
            selectedPlan: plan,
            routePlan: input.record,
          }),
      routeUrls,
      builds,
      router,
      events,
      provider,
      plan: readinessPlan,
      initial,
      credentialUnready: applied.credentialUnready,
      services: activationServices,
      ...(waves.length === 1 ? {} : { wave: { plan: wave, index } }),
      ...(input.forceAppBuild === true ? { forceAppBuild: true } : {}),
      ...(signal === undefined ? {} : { signal }),
      ...(input.landofileRouter === undefined ? {} : { landofileRouter: input.landofileRouter }),
    };
    if (last) {
      const ready = yield* completeStartup(completion);
      return {
        ready,
        servicesRemoved,
        services: outcomes,
        ...(credentialChanges.length === 0 ? {} : { credentialChanges }),
      };
    }
    yield* completeStartup({ policy: "user-wave", request: completion });
  }
  return yield* Effect.die("An activation must have at least one apply wave.");
}, Effect.scoped);
