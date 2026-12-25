import { annotateFailureRole, mapFailures } from "@lando/sdk/command-result";
import {
  ServiceName,
  type ServicePlan,
  type StartedServiceArtifact,
  clonedServiceParent,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import {
  BuildOrchestrator,
  ConfigService,
  EnvironmentValueResolver,
  EventService,
  PathsService,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { Cause, Context, Effect, Exit, Layer, Option } from "effect";
import { buildPrepareJobConsumer } from "../planner/build-prepare.ts";
import { derivedServiceSource } from "../planner/derived-source.ts";
import { captureHostProbeRunners, validateHealthcheckExecution } from "../subsystems/healthcheck/attempt.ts";
import { runAppBuild } from "./build-app-runner.ts";
import { buildStepFor } from "./build-artifact-cache.ts";
import { publishArtifactBuildStepSkip, redactedBuildContext } from "./build-artifact-events.ts";
import { artifactBuildStoreKey } from "./build-artifact-name.ts";
import { ArtifactOutcomesRef, artifactOutcomesForPlan } from "./build-artifact-outcomes.ts";
import { sweepBuiltArtifacts } from "./build-artifact-reclamation.ts";
import { openArtifactBuildResults } from "./build-artifact-results.ts";
import { serviceWithArtifact } from "./build-artifact-runner.ts";
import { buildService } from "./build-artifact-service.ts";
import { sameArtifactBuild } from "./build-key.ts";
import { BuildOwner } from "./build-owner.ts";
import { resolveBuildProxy } from "./build-proxy.ts";
import { registerBuildRedaction } from "./build-redaction.ts";
import { buildResultsError } from "./build-results.ts";
import { openBuildSecrets } from "./build-secrets.ts";
import { BuildSourceStore } from "./build-source-store.ts";
import { makeBuildTaskProgress } from "./build-task-progress.ts";
import { sweepAppBuildTranscripts } from "./build-transcript-cleanup.ts";

const SelectedProvider = Context.Reference<RuntimeProviderShape | undefined>(
  "@lando/engine/SelectedBuildProvider",
  { defaultValue: (): RuntimeProviderShape | undefined => undefined },
);

/**
 * The artifact builds one lifecycle operation shares. A step that needs a service's image before
 * the operation's own build (an ephemeral `pre-start` step) builds it with the operation's
 * `refresh`; within the operation each service is refreshed once, and later builds reuse that
 * result instead of refreshing it again.
 */
export interface OperationBuilds {
  readonly refresh: boolean;
  readonly built: Map<ServiceName, string>;
}

export const OperationBuildsRef = Context.Reference<OperationBuilds | undefined>(
  "@lando/engine/OperationBuilds",
  { defaultValue: (): OperationBuilds | undefined => undefined },
);

export const withOperationBuilds = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  options: { readonly refresh: boolean },
): Effect.Effect<A, E, R> =>
  Effect.suspend(() =>
    effect.pipe(Effect.provideService(OperationBuildsRef, { refresh: options.refresh, built: new Map() })),
  );

export const withBuildProvider = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  provider: RuntimeProviderShape,
): Effect.Effect<A, E, R> => effect.pipe(Effect.provideService(SelectedProvider, provider));

type Services = Readonly<Record<string, ServicePlan>>;

const AppServices = Context.Reference<Services | undefined>("@lando/engine/AppBuildServices", {
  defaultValue: (): Services | undefined => undefined,
});

/**
 * Names the whole app to a build of only some services. A generated service selected without its
 * parent then still finds that it shares the parent's image.
 */
export const withAppServices = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  services: Services,
): Effect.Effect<A, E, R> => effect.pipe(Effect.provideService(AppServices, services));

/** The service whose artifact build `service` shares: its own inputs would build the same image. */
const sharedBuildSource = (service: ServicePlan, app: Services): string | undefined => {
  const parentName = clonedServiceParent(service);
  const parent = parentName === undefined ? undefined : app[parentName];
  // The app's own copy of the service is compared, because a selected one can carry start overlays.
  if (parent === undefined || !sameArtifactBuild(app[service.name] ?? service, parent))
    return derivedServiceSource(service);
  return derivedServiceSource(parent) ?? parent.name;
};

const artifactBuildTargets = (selected: Services, app: Services) => {
  const targets = new Map<string, ServicePlan>();
  for (const service of Object.values(selected)) {
    if (buildPrepareJobConsumer(service) !== undefined) continue;
    const source = sharedBuildSource(service, app);
    if (source === undefined) {
      targets.set(service.name, service);
    } else if (!Object.hasOwn(selected, source) && !targets.has(source)) {
      // A selection without the source carries the finalized image inputs. Build under the
      // source's name for the provider, build key and receipt, never for apply.
      const { provenance: _provenance, ...inputs } = service;
      targets.set(source, { ...inputs, name: ServiceName.make(source) });
    }
  }
  return Object.fromEntries(targets);
};

const buildWaves = (
  services: ReadonlyArray<ServicePlan>,
  selected: Services,
): ReadonlyArray<ReadonlyArray<ServicePlan>> => {
  const waitsForParent = (service: ServicePlan): boolean => {
    const parent = clonedServiceParent(service);
    return parent !== undefined && Object.hasOwn(selected, parent);
  };
  return [services.filter((service) => !waitsForParent(service)), services.filter(waitsForParent)].filter(
    (wave) => wave.length > 0,
  );
};

/** Only the artifact crosses from a build target to a worker, companion, or prepare job. */
const withSharedArtifacts = (
  selected: Services,
  app: Services,
  realized: ReadonlyMap<string, ServicePlan>,
): Record<string, ServicePlan> =>
  Object.fromEntries(
    Object.entries(selected).map(([name, service]) => {
      const own = realized.get(name);
      if (own !== undefined) return [name, own];
      const source = buildPrepareJobConsumer(service) ?? sharedBuildSource(service, app);
      const artifact = source === undefined ? undefined : realized.get(source)?.artifact;
      if (artifact?.kind !== "ref") return [name, service];
      return [
        name,
        serviceWithArtifact(service, {
          providerId: service.provider,
          ref: artifact.ref,
          ...(artifact.digest === undefined ? {} : { digest: artifact.digest }),
          ...(artifact.origin === undefined ? {} : { origin: artifact.origin }),
        }),
      ];
    }),
  );

export const layer = Layer.effect(
  BuildOrchestrator,
  Effect.gen(function* () {
    const events = yield* EventService;
    const paths = yield* PathsService;
    const registry = yield* RuntimeProviderRegistry;
    const stateStore = yield* StateStore;
    const sourceStore = yield* Effect.serviceOption(BuildSourceStore);
    const config = Option.getOrUndefined(yield* Effect.serviceOption(ConfigService));
    const secretResolver = yield* Effect.serviceOption(EnvironmentValueResolver);
    const hostProbeRunners = yield* captureHostProbeRunners;

    return BuildOrchestrator.of({
      build: Effect.fn("BuildOrchestrator.build")(function* (plan, options) {
        yield* validateHealthcheckExecution(plan, hostProbeRunners);
        const refresh = options?.refresh === true;
        const operation = yield* OperationBuildsRef;
        const operationKeys = operation?.refresh === refresh ? operation.built : undefined;
        const artifacts = artifactOutcomesForPlan(yield* ArtifactOutcomesRef, plan.id);
        const provider = (yield* SelectedProvider) ?? (yield* registry.select(plan));
        const buildProxy = yield* resolveBuildProxy(config);
        const redaction = yield* registerBuildRedaction(plan, buildProxy.proxy);
        const app = (yield* AppServices) ?? plan.services;
        const targets = artifactBuildTargets(plan.services, app);
        const progress = makeBuildTaskProgress(events, { ...plan, services: targets });
        const storeKey = yield* artifactBuildStoreKey(paths.roots.userCacheRoot).pipe(
          mapFailures((cause) => buildResultsError(provider.id, cause)),
        );
        const activity = { dispatched: false, dropped: false };
        return yield* Effect.gen(function* () {
          yield* progress.startTree;
          const bucket = yield* openArtifactBuildResults(stateStore).pipe(
            mapFailures((cause) => buildResultsError(provider.id, cause)),
          );
          const cachedArtifacts =
            (yield* bucket.get.pipe(mapFailures((cause) => buildResultsError(provider.id, cause))))
              ?.results ?? [];
          const buildSecrets = yield* openBuildSecrets(secretResolver, plan);
          const buildBatch = (batch: ReadonlyArray<ServicePlan>) =>
            Effect.forEach(
              batch,
              (service) =>
                buildService({
                  events,
                  paths,
                  progress,
                  provider,
                  refresh,
                  previousBuildKey: operationKeys?.get(service.name),
                  plan,
                  redaction,
                  buildProxy,
                  service,
                  stateStore,
                  sourceStore,
                  buildSecrets,
                  storeKey,
                  cachedArtifacts,
                  activity,
                  artifacts,
                }),
              { concurrency: 2 },
            );
          const built = yield* Effect.forEach(buildWaves(Object.values(targets), plan.services), buildBatch, {
            concurrency: 1,
          }).pipe(Effect.map((waves) => waves.flat()));
          const realized = new Map<string, ServicePlan>();
          for (const { service, buildKey, outcome } of built) {
            realized.set(service.name, service);
            artifacts.set(service.name, outcome);
            operationKeys?.set(service.name, buildKey);
          }
          for (const service of Object.values(plan.services)) {
            if (realized.has(service.name)) continue;
            const source = buildPrepareJobConsumer(service) ?? sharedBuildSource(service, app);
            if (source === undefined || !realized.has(source)) continue;
            const inherited = artifacts.get(source);
            if (inherited !== undefined) artifacts.set(service.name, inherited);
          }
          const services = withSharedArtifacts(plan.services, app, realized);
          if (built.some((entry) => entry.dispatched))
            yield* sweepAppBuildTranscripts({
              providerId: provider.id,
              userDataRoot: paths.roots.userDataRoot,
              owner: BuildOwner.fromPlan(plan),
              phase: "artifact",
              stateStore,
              redact: (text) => redaction.redactor.redactString(text),
            });
          const snapshot = new Map<string, StartedServiceArtifact>();
          for (const service of Object.values(plan.services)) {
            const outcome = artifacts.get(service.name);
            if (outcome !== undefined) snapshot.set(String(service.name), outcome);
          }
          return { plan: { ...plan, services }, artifacts: snapshot };
        }).pipe(
          Effect.scoped,
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return progress.completeTree;
            return Effect.gen(function* () {
              const queued = progress.unsettledServices();
              for (const service of queued) yield* progress.abortTask(service);
              yield* Cause.hasInterruptsOnly(exit.cause) ? progress.interruptTree : progress.failTree;
              if (exit.cause.reasons.every(Cause.isFailReason)) {
                for (const service of progress.abortedServices()) {
                  yield* buildStepFor(provider, service, plan).pipe(
                    Effect.flatMap((step) =>
                      publishArtifactBuildStepSkip(
                        events,
                        redactedBuildContext(redaction.redactor, plan, service),
                        step,
                        "phase-aborted",
                      ),
                    ),
                    Effect.catchCause((cause) => Effect.failCause(annotateFailureRole(cause, "cleanup"))),
                  );
                }
              }
            });
          }),
          Effect.onExit((exit) =>
            (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) ||
            (!activity.dispatched && !activity.dropped)
              ? Effect.void
              : sweepBuiltArtifacts([provider.id], (text) => redaction.redactor.redactString(text)).pipe(
                  Effect.provideService(PathsService, paths),
                  Effect.provideService(StateStore, stateStore),
                  Effect.provideService(RuntimeProviderRegistry, registry),
                ),
          ),
        );
      }),
      buildApp: Effect.fn("BuildOrchestrator.buildApp")(function* (plan, options) {
        const redaction = yield* registerBuildRedaction(plan);
        const provider = (yield* SelectedProvider) ?? (yield* registry.select(plan));
        yield* runAppBuild(
          { events, paths, provider, plan, redaction, stateStore, hostProbeRunners },
          options,
        );
      }),
    });
  }),
);
