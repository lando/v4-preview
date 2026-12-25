import {
  type AppFeatureMutatorRefusal,
  appFeatureMutatorRefusal,
  appFeatureServiceView,
  makeAppFeatureMutationLedger,
} from "@lando/sdk/app-features";
import { AppFeatureCycleError, type AppFeatureError } from "@lando/sdk/errors";
import type { ProviderCapabilities } from "@lando/sdk/schema";
import type { AppFeatureDefinition } from "@lando/sdk/services";
import { Effect, Graph, Option } from "effect";
import { makeAppFeatureContext } from "./app-feature-mutations.ts";
import {
  type PreparedAppComposition,
  declarePreparedAppFeature,
  prepareAppFeatures,
} from "./app-feature-preparation.ts";
import { decodeAppFeatureConfig } from "./app-feature-selection.ts";
import type {
  ActivatedAppFeature,
  ActivationPlan,
  AppFeatureApplicationInput,
  ComposeAppFeaturesInput,
  ComposeAppFeaturesResult,
  RecordedClonedService,
} from "./app-feature-types.ts";
import { invalidAcquisitionError } from "./build-step-acquisitions.ts";
import { reservedBuildStepError } from "./reserved-build-step.ts";

export { snapshotAppFeatureEnv } from "./app-feature-selection.ts";
export type * from "./app-feature-types.ts";

const hasExplicitTrigger = (feature: AppFeatureDefinition): boolean => {
  const services = feature.activatedBy?.services;
  return services?.type !== undefined || services?.hasFeature !== undefined;
};
const detectCycle = (plans: readonly ActivationPlan[]): AppFeatureCycleError | undefined => {
  const indices = new Map<string, Graph.NodeIndex>();
  const graph = Graph.directed<string, undefined>((mutable) => {
    for (const plan of plans) {
      const id = plan.feature.definition.id;
      if (!indices.has(id)) indices.set(id, Graph.addNode(mutable, id));
    }
    for (const left of plans) {
      const writable = new Set(left.writableServices);
      const source = indices.get(left.feature.definition.id);
      if (source === undefined) continue;
      for (const right of plans) {
        if (
          left.feature.definition.id === right.feature.definition.id ||
          !hasExplicitTrigger(right.feature.definition)
        )
          continue;
        if (right.triggeredByServices.some((service) => writable.has(service))) {
          const target = indices.get(right.feature.definition.id);
          if (target !== undefined) Graph.addEdge(mutable, source, target, undefined);
        }
      }
    }
  });
  const found = Graph.findCycle(graph);
  if (Option.isSome(found)) {
    const cycle = found.value.path
      .slice(0, -1)
      .map((index) => Option.getOrThrow(Graph.getNode(graph, index)));
    return new AppFeatureCycleError({
      message: `App features form a mutation cycle: ${cycle.join(" -> ")}`,
      cycle,
      remediation:
        "Declare or narrow each feature's mutates to the services it actually writes, or break the mutual mutation so no two features write each other's trigger services.",
    });
  }
  return undefined;
};
export const applyPreparedAppFeatures = Effect.fn("AppPlanner.applyPreparedFeatures")(function* (
  input: AppFeatureApplicationInput,
  prepared: PreparedAppComposition,
): Effect.fn.Return<ComposeAppFeaturesResult, AppFeatureError> {
  const activations = prepared.activations;
  const cycle = detectCycle(activations);
  if (cycle !== undefined) return yield* Effect.fail(cycle);
  const ledger = makeAppFeatureMutationLedger();
  const viewsByName = new Map(
    input.services.map((draft) => [draft.serviceName, appFeatureServiceView(draft)] as const),
  );
  const activatedFeatures: ActivatedAppFeature[] = [];
  const globalServices: string[] = [];
  const providerCapabilities: Array<keyof ProviderCapabilities> = [];
  const clones: RecordedClonedService[] = [];
  for (const plan of activations) {
    const config = plan.originalDecodedConfig ?? (yield* decodeAppFeatureConfig(plan.feature));
    const stepCounts = input.services.map((service) => service.buildSteps.length);
    const firstClone = clones.length;
    let firstRefusal: (() => AppFeatureMutatorRefusal | undefined) | undefined;
    const applyExit = yield* Effect.exit(
      Effect.suspend(() => {
        const made = makeAppFeatureContext({
          feature: plan.feature,
          composition: input,
          config,
          selectedNames: plan.selectedServices,
          writableNames: plan.writableServices,
          ledger,
          clones,
          viewsByName,
        });
        firstRefusal = made.firstRefusal;
        return plan.feature.definition.apply(made.context);
      }),
    );
    // A refusal apply caught and swallowed still fails planning: the write it
    // refused (or the clone it rejected) must not ride into a successful plan
    // behind partial writes.
    const recordedRefusal = firstRefusal?.();
    if (recordedRefusal !== undefined) return yield* Effect.fail(recordedRefusal);
    if (applyExit._tag === "Failure") {
      const refusal = appFeatureMutatorRefusal(applyExit.cause);
      if (refusal !== undefined) return yield* Effect.fail(refusal);
      return yield* Effect.failCause(applyExit.cause);
    }
    const addedSteps = [
      ...input.services.flatMap((service, index) => service.buildSteps.slice(stepCounts[index])),
      ...clones.slice(firstClone).flatMap((clone) => clone.extraBuildSteps ?? []),
    ];
    const invalidSources = invalidAcquisitionError(plan.feature.definition.id, addedSteps);
    if (invalidSources !== undefined) return yield* Effect.fail(invalidSources);
    const reserved = reservedBuildStepError(plan.feature.definition.id, addedSteps);
    if (reserved !== undefined) return yield* Effect.fail(reserved);
    activatedFeatures.push({
      id: plan.feature.definition.id,
      ...(plan.feature.pluginId === undefined ? {} : { pluginId: plan.feature.pluginId }),
      priority: plan.feature.definition.priority,
      selectedServices: plan.selectedServices,
      triggeredByServices: plan.triggeredByServices,
    });
    globalServices.push(...(plan.feature.definition.requires?.globalServices ?? []));
    providerCapabilities.push(...(plan.feature.definition.requires?.providerCapabilities ?? []));
  }
  return {
    activatedFeatures,
    requires: {
      globalServices: [...new Set(globalServices)],
      providerCapabilities: [...new Set(providerCapabilities)],
    },
    clones,
  };
});

export const composeAppFeatures = Effect.fn("AppPlanner.composeFeatures")(function* (
  input: ComposeAppFeaturesInput,
) {
  const selectionInput = { ...input, services: input.services.map(appFeatureServiceView) };
  const result = yield* prepareAppFeatures(selectionInput);
  const failure = result.errors[0];
  if (failure !== undefined) return yield* Effect.fail(failure.error);
  const activations = [];
  for (const activation of result.prepared.activations) {
    const declared = yield* declarePreparedAppFeature(activation, selectionInput);
    for (const service of input.services) {
      const contributions = declared.contributions[service.serviceName];
      if (contributions !== undefined) service.endpoints.push(...contributions);
    }
    activations.push(declared.activation);
  }
  return yield* applyPreparedAppFeatures(input, { ...result.prepared, activations });
});
