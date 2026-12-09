import { annotateFailureRole, mapFailures } from "@lando/sdk/command-result";
import { type ServicePlan, clonedServiceParent } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import {
  BuildOrchestrator,
  EventService,
  PathsService,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { Cause, Context, Effect, Exit, Layer } from "effect";
import { buildPrepareJobConsumer } from "../planner/build-prepare.ts";
import { captureHostProbeRunners, validateHealthcheckExecution } from "../subsystems/healthcheck/attempt.ts";
import { runAppBuild } from "./build-app-runner.ts";
import { buildStepFor } from "./build-artifact-cache.ts";
import { publishArtifactBuildStepSkip, redactedBuildContext } from "./build-artifact-events.ts";
import { artifactBuildStoreKey } from "./build-artifact-name.ts";
import { sweepBuiltArtifacts } from "./build-artifact-reclamation.ts";
import { openArtifactBuildResults } from "./build-artifact-results.ts";
import { serviceWithArtifact } from "./build-artifact-runner.ts";
import { buildService } from "./build-artifact-service.ts";
import { BuildOwner } from "./build-owner.ts";
import { registerBuildRedaction } from "./build-redaction.ts";
import { buildResultsError } from "./build-results.ts";
import { BuildSourceStore } from "./build-source-store.ts";
import { makeBuildTaskProgress } from "./build-task-progress.ts";
import { sweepAppBuildTranscripts } from "./build-transcript-cleanup.ts";

export { BuildOrchestrator } from "@lando/sdk/services";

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
  readonly built: Set<string>;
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
    effect.pipe(Effect.provideService(OperationBuildsRef, { refresh: options.refresh, built: new Set() })),
  );

export const withBuildProvider = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  provider: RuntimeProviderShape,
): Effect.Effect<A, E, R> => effect.pipe(Effect.provideService(SelectedProvider, provider));

const buildWaves = (services: ReadonlyArray<ServicePlan>): ReadonlyArray<ReadonlyArray<ServicePlan>> => {
  const names = new Set(services.map((service) => String(service.name)));
  const waitsForParent = (service: ServicePlan): boolean => {
    const parent = clonedServiceParent(service);
    return parent !== undefined && names.has(parent);
  };
  return [services.filter((service) => !waitsForParent(service)), services.filter(waitsForParent)].filter(
    (wave) => wave.length > 0,
  );
};

/** A prepare job runs on its service's built image, so it takes that artifact instead of building one. */
const withPrepareJobArtifacts = (
  services: Readonly<Record<string, ServicePlan>>,
): Record<string, ServicePlan> =>
  Object.fromEntries(
    Object.entries(services).map(([name, service]) => {
      const consumer = buildPrepareJobConsumer(service);
      const artifact = consumer === undefined ? undefined : services[consumer]?.artifact;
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
    const hostProbeRunners = yield* captureHostProbeRunners;

    return BuildOrchestrator.of({
      build: Effect.fn("BuildOrchestrator.build")(function* (plan, options) {
        yield* validateHealthcheckExecution(plan, hostProbeRunners);
        const refresh = options?.refresh === true;
        const operation = yield* OperationBuildsRef;
        const provider = (yield* SelectedProvider) ?? (yield* registry.select(plan));
        const redaction = yield* registerBuildRedaction(plan);
        // Prepare jobs build nothing of their own; their service's build covers them.
        const buildable = {
          ...plan,
          services: Object.fromEntries(
            Object.entries(plan.services).filter(
              ([, service]) => buildPrepareJobConsumer(service) === undefined,
            ),
          ),
        };
        const progress = makeBuildTaskProgress(events, buildable);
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
          const buildBatch = (batch: ReadonlyArray<ServicePlan>) =>
            Effect.forEach(
              batch,
              (service) =>
                buildService({
                  events,
                  paths,
                  progress,
                  provider,
                  refresh: refresh && operation?.built.has(String(service.name)) !== true,
                  plan,
                  redaction,
                  service,
                  stateStore,
                  sourceStore,
                  storeKey,
                  cachedArtifacts,
                  activity,
                }),
              { concurrency: 2 },
            );
          const built = yield* Effect.forEach(buildWaves(Object.values(buildable.services)), buildBatch, {
            concurrency: 1,
          }).pipe(Effect.map((waves) => waves.flat()));
          const realized: Record<string, ServicePlan> = { ...plan.services };
          for (const { service } of built) realized[service.name] = service;
          if (refresh) for (const { service } of built) operation?.built.add(String(service.name));
          const services = withPrepareJobArtifacts(realized);
          if (built.some((entry) => entry.dispatched))
            yield* sweepAppBuildTranscripts({
              providerId: provider.id,
              userDataRoot: paths.roots.userDataRoot,
              owner: BuildOwner.fromPlan(plan),
              phase: "artifact",
              stateStore,
              redact: (text) => redaction.redactor.redactString(text),
            });
          return { ...plan, services };
        }).pipe(
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return progress.completeTree;
            return Effect.gen(function* () {
              const queued = progress.unsettledServices();
              for (const service of queued) yield* progress.abortTask(service);
              yield* Cause.hasInterruptsOnly(exit.cause) ? progress.interruptTree : progress.failTree;
              if (exit.cause.reasons.every(Cause.isFailReason)) {
                for (const service of progress.abortedServices()) {
                  yield* buildStepFor(provider, service).pipe(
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
