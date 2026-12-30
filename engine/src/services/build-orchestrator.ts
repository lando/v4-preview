import { annotateFailureRole, mapFailures } from "@lando/sdk/command-result";
import { type ServicePlan, type StartedServiceArtifact, clonedServiceParent } from "@lando/sdk/schema";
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
import { captureHostProbeRunners, validateHealthcheckExecution } from "../subsystems/healthcheck/attempt.ts";
import { runAppBuild } from "./build-app-runner.ts";
import { buildStepFor } from "./build-artifact-cache.ts";
import { publishArtifactBuildStepSkip, redactedBuildContext } from "./build-artifact-events.ts";
import { artifactBuildStoreKey } from "./build-artifact-name.ts";
import { ArtifactOutcomesRef, artifactOutcomesForPlan } from "./build-artifact-outcomes.ts";
import { projectArtifacts } from "./build-artifact-projection.ts";
import { sweepBuiltArtifacts } from "./build-artifact-reclamation.ts";
import { openArtifactBuildResults } from "./build-artifact-results.ts";
import { reuseOperationBuilds } from "./build-artifact-reuse.ts";
import { buildService } from "./build-artifact-service.ts";
import {
  type PlannedServices,
  artifactBuildTargets,
  sharedBuildSource,
  withSharedArtifacts,
} from "./build-artifact-sharing.ts";
import { BuildOwner } from "./build-owner.ts";
import { resolveBuildProxy } from "./build-proxy.ts";
import { registerBuildRedaction } from "./build-redaction.ts";
import { buildResultsError } from "./build-results.ts";
import { openBuildSecrets } from "./build-secrets.ts";
import { BuildSourceStore } from "./build-source-store.ts";
import { makeBuildTaskProgress } from "./build-task-progress.ts";
import { sweepAppBuildTranscripts } from "./build-transcript-cleanup.ts";
import { reportAllUnavailable } from "./needed-secrets.ts";
import { type OperationBuild, OperationImagesRef, operationBuildKey } from "./operation-images.ts";

const SelectedProvider = Context.Reference<RuntimeProviderShape | undefined>(
  "@lando/engine/SelectedBuildProvider",
  { defaultValue: (): RuntimeProviderShape | undefined => undefined },
);

export const withBuildProvider = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  provider: RuntimeProviderShape,
): Effect.Effect<A, E, R> => effect.pipe(Effect.provideService(SelectedProvider, provider));

const AppServices = Context.Reference<PlannedServices | undefined>("@lando/engine/AppBuildServices", {
  defaultValue: (): PlannedServices | undefined => undefined,
});

/**
 * Names the whole app to a build of only some services. A generated service selected without its
 * parent then still finds that it shares the parent's image.
 */
export const withAppServices = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  services: PlannedServices,
): Effect.Effect<A, E, R> => effect.pipe(Effect.provideService(AppServices, services));

const buildWaves = (
  services: ReadonlyArray<ServicePlan>,
  selected: PlannedServices,
): ReadonlyArray<ReadonlyArray<ServicePlan>> => {
  const waitsForParent = (service: ServicePlan): boolean => {
    const parent = clonedServiceParent(service);
    return parent !== undefined && Object.hasOwn(selected, parent);
  };
  return [services.filter((service) => !waitsForParent(service)), services.filter(waitsForParent)].filter(
    (wave) => wave.length > 0,
  );
};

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
        const operation = yield* OperationImagesRef;
        const operationBuilds = operation?.refresh === refresh ? operation.built : undefined;
        const artifacts = artifactOutcomesForPlan(yield* ArtifactOutcomesRef, plan.id);
        const provider = (yield* SelectedProvider) ?? (yield* registry.select(plan));
        const buildProxy = yield* resolveBuildProxy(config);
        const redaction = yield* registerBuildRedaction(plan, buildProxy.proxy);
        const app = (yield* AppServices) ?? plan.services;
        const targets = artifactBuildTargets(plan.services, app);
        const settle = (built: ReadonlyArray<OperationBuild & { readonly service: ServicePlan }>) => {
          const realized = new Map<string, ServicePlan>();
          for (const { service, outcome } of built) {
            realized.set(service.name, service);
            artifacts.set(service.name, outcome);
          }
          for (const service of Object.values(plan.services)) {
            if (realized.has(service.name)) continue;
            const source = buildPrepareJobConsumer(service) ?? sharedBuildSource(service, app);
            if (source === undefined || !realized.has(source)) continue;
            const inherited = artifacts.get(source);
            if (inherited !== undefined) artifacts.set(service.name, inherited);
          }
          const services = withSharedArtifacts(plan.services, app, realized);
          const snapshot = new Map<string, StartedServiceArtifact>();
          for (const service of Object.values(plan.services)) {
            const outcome = artifacts.get(service.name);
            if (outcome !== undefined) snapshot.set(String(service.name), outcome);
          }
          return { plan: { ...plan, services }, artifacts: snapshot };
        };
        const reused =
          operationBuilds === undefined
            ? undefined
            : yield* reuseOperationBuilds({ provider, plan, targets, refresh, built: operationBuilds });
        if (reused !== undefined) return settle(reused);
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
          const completed = new Set<string>();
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
                  previousBuildKey: operationBuilds?.get(operationBuildKey(plan, service))?.buildKey,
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
                }).pipe(Effect.tap(() => Effect.sync(() => completed.add(service.name)))),
              { concurrency: 2 },
            );
          const built = yield* Effect.forEach(buildWaves(Object.values(targets), plan.services), buildBatch, {
            concurrency: 1,
          }).pipe(
            Effect.map((waves) => waves.flat()),
            // The first missing secret ends the phase, so name what the other images need as well. One that
            // still has to be pulled counts too: whether it would be built is unknown until then.
            reportAllUnavailable(
              Effect.suspend(() => {
                const needsSecrets = (service: ServicePlan) => (service.buildSecrets?.length ?? 0) > 0;
                const waiting = Object.values(targets).filter(
                  (service) => needsSecrets(service) && !completed.has(service.name),
                );
                return refresh
                  ? buildSecrets.unavailable(waiting)
                  : projectArtifacts(
                      { provider, plan, app, stateStore, storeKey },
                      new Set(
                        Object.values(plan.services)
                          .filter(needsSecrets)
                          .map(({ name }) => name),
                      ),
                    ).pipe(
                      Effect.flatMap(({ reused }) =>
                        buildSecrets.unavailable(waiting.filter(({ name }) => !reused.has(name))),
                      ),
                    );
              }),
            ),
          );
          for (const { service, buildKey, source, artifact, outcome } of built)
            operationBuilds?.set(operationBuildKey(plan, service), { buildKey, source, artifact, outcome });
          if (built.some((entry) => entry.dispatched))
            yield* sweepAppBuildTranscripts({
              providerId: provider.id,
              userDataRoot: paths.roots.userDataRoot,
              owner: BuildOwner.fromPlan(plan),
              phase: "artifact",
              stateStore,
              redact: (text) => redaction.redactor.redactString(text),
            });
          return settle(built);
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
