import { ProviderInternalError } from "@lando/sdk/errors";
import type { AppPlanBase, BuildStep, ServicePlan } from "@lando/sdk/schema";
import { ServiceBuildStepAdvisory } from "@lando/sdk/services";
import { Graph, Result, Schema } from "effect";

import { appBuildKeyForStep } from "./build-key.ts";
import { selectCommandIdentity } from "./execution-identity.ts";

const ProviderCommandSpec = Schema.Struct({
  command: Schema.Array(Schema.String),
  cwd: Schema.optionalKey(Schema.String),
  env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  stdin: Schema.optionalKey(Schema.Literals(["inherit", "ignore"])),
  tty: Schema.optionalKey(Schema.Boolean),
});

const AppBuildStepIntent = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  phase: Schema.String,
  // A feature declares the SDK's argv or shell-string form; authored steps record the provider command spec.
  command: Schema.Union([ProviderCommandSpec, Schema.Array(Schema.String), Schema.String]),
  dependsOn: Schema.optionalKey(Schema.Array(Schema.String)),
  user: Schema.optionalKey(Schema.String),
  advisory: Schema.optionalKey(ServiceBuildStepAdvisory),
});
type AppBuildStepIntent = Omit<typeof AppBuildStepIntent.Type, "command"> & {
  readonly command: typeof ProviderCommandSpec.Type;
};

export interface AppStep {
  readonly command: AppBuildStepIntent["command"];
  readonly step: BuildStep;
  /** The warning a failure of this step reports instead of failing the build. */
  readonly advisory?: ServiceBuildStepAdvisory;
  /** What task rows call the step: the service, numbered when the service has several app steps. */
  readonly subject: string;
}

/** Row label of an app step; its settled summaries name the same subject. */
export const appStepLabel = (appStep: AppStep): string => `Build ${appStep.subject}`;

export type AppStepBatchPlan =
  | { readonly _tag: "Batches"; readonly batches: ReadonlyArray<ReadonlyArray<AppStep>> }
  | { readonly _tag: "Cycle"; readonly edges: ReadonlyArray<string> };

export const appBuildCycle = (providerId: string, edges: readonly string[]) =>
  new ProviderInternalError({
    providerId,
    operation: "buildAppPlan",
    message: "App build steps contain a dependency cycle.",
    details: { edges },
    remediation: "Remove the cyclic app build-step dependencies and retry.",
  });

/** A string runs through `sh -c`, as a build step's string command does. */
const providerCommandSpec = (
  command: typeof AppBuildStepIntent.Type.command,
): typeof ProviderCommandSpec.Type =>
  typeof command === "string"
    ? { command: ["sh", "-c", command] }
    : Schema.is(ProviderCommandSpec)(command)
      ? command
      : { command };

const appBuildIntents = (service: ServicePlan, advisory: boolean): ReadonlyArray<AppBuildStepIntent> => {
  const extension = service.extensions["@lando/core/service-features"];
  if (typeof extension !== "object" || extension === null || !("buildSteps" in extension)) return [];
  if (!Array.isArray(extension.buildSteps)) return [];
  return extension.buildSteps.flatMap((entry) => {
    if (typeof entry !== "object" || entry === null || !("phase" in entry) || entry.phase !== "app") {
      return [];
    }
    const decoded = Schema.decodeUnknownResult(AppBuildStepIntent)(entry);
    if (Result.isFailure(decoded) || (decoded.success.advisory !== undefined) !== advisory) return [];
    return [{ ...decoded.success, command: providerCommandSpec(decoded.success.command) }];
  });
};

const stepIdFor = (service: ServicePlan, intent: AppBuildStepIntent, index: number): string =>
  `${String(service.name)}:app:${intent.id ?? index + 1}`;

const stepFor = (
  service: ServicePlan,
  intent: AppBuildStepIntent,
  intents: ReadonlyArray<AppBuildStepIntent>,
  index: number,
): AppStep => {
  const id = stepIdFor(service, intent, index);
  const previous = index === 0 ? undefined : intents[index - 1];
  const dependencies = [
    ...(intent.dependsOn ?? []).map((dependency) => {
      const localIndex = intents.findIndex((candidate) => candidate.id === dependency);
      const local = localIndex < 0 ? undefined : intents[localIndex];
      return local === undefined ? dependency : stepIdFor(service, local, localIndex);
    }),
    ...(previous === undefined ? [] : [stepIdFor(service, previous, index - 1)]),
  ];
  // An app step runs with the same identity a user command gets, and the
  // identity is part of both the step and its build key so a changed mapping
  // cannot reuse the earlier success.
  const identity = selectCommandIdentity({ stepUser: intent.user, service });
  const command =
    Object.keys(identity.environment).length === 0
      ? intent.command
      : {
          ...intent.command,
          env: { ...identity.environment, ...intent.command.env },
        };
  const name = String(service.name);
  return {
    command,
    ...(intent.advisory === undefined ? {} : { advisory: intent.advisory }),
    subject: intents.length === 1 ? name : `${name} (${index + 1} of ${intents.length})`,
    step: {
      id,
      service: service.name,
      phase: "app",
      kind: "execStream",
      command: command.command,
      dependsOn: [...new Set(dependencies)],
      ...(identity.user === undefined ? {} : { user: identity.user }),
      buildKey: appBuildKeyForStep({
        command,
        service,
        stepId: id,
        ...(identity.user === undefined ? {} : { user: identity.user }),
      }),
    },
  };
};

export const appStepBatches = (steps: ReadonlyArray<AppStep>): AppStepBatchPlan => {
  const indices = new Map<string, Graph.NodeIndex>();
  const pending = Graph.beginMutation(
    Graph.directed<AppStep, string>((mutable) => {
      for (const entry of steps) indices.set(entry.step.id, Graph.addNode(mutable, entry));
      for (const { step } of steps) {
        const dependent = indices.get(step.id);
        if (dependent === undefined) continue;
        for (const dependency of step.dependsOn) {
          const predecessor = indices.get(dependency);
          if (predecessor !== undefined) {
            Graph.addEdge(mutable, predecessor, dependent, `${step.id} -> ${dependency}`);
          }
        }
      }
    }),
  );
  const batches: Array<ReadonlyArray<AppStep>> = [];
  while (Graph.nodeCount(pending) > 0) {
    const ready = [...Graph.entries(Graph.nodes(pending))].filter(
      ([index]) => Graph.inDegree(pending, index) === 0,
    );
    if (ready.length === 0) {
      return {
        _tag: "Cycle",
        edges: [...Graph.values(Graph.edges(pending))].map((edge) => edge.data),
      };
    }
    batches.push(ready.map(([, entry]) => entry));
    for (const [index] of ready) Graph.removeNode(pending, index);
  }
  return { _tag: "Batches", batches };
};

/** A parked service's steps wait for its next ordinary start, which gives it a new container. */
const stepsOf = (plan: AppPlanBase, advisory: boolean): ReadonlyArray<AppStep> =>
  Object.values(plan.services).flatMap((service) => {
    if (service.parked === true) return [];
    const intents = appBuildIntents(service, advisory);
    return intents.map((intent, index) => stepFor(service, intent, intents, index));
  });

/** The app steps the build phase shows and schedules. */
export const appSteps = (plan: AppPlanBase): ReadonlyArray<AppStep> => stepsOf(plan, false);

/** Steps that run quietly beside the build phase; see `runAdvisoryAppSteps`. */
export const advisoryAppSteps = (plan: AppPlanBase): ReadonlyArray<AppStep> => stepsOf(plan, true);

export const providerCommand = (command: AppStep["command"]) => ({
  command: command.command,
  ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
  ...(command.env === undefined ? {} : { env: command.env }),
  ...(command.stdin === undefined ? {} : { stdin: command.stdin }),
  ...(command.tty === undefined ? {} : { tty: command.tty }),
});
