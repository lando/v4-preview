import type { TaskTreeChild } from "@lando/sdk/events";
import {
  type ProgressEmitter,
  type TaskTreeController,
  type TaskTreeSummaries,
  makeTaskTree,
  runWithTaskTree,
} from "@lando/sdk/task-progress";
import { Effect } from "effect";

import { type ServiceAddressObservation, serviceStateSummary } from "./connection-collector.ts";
import { applyTreeId, startGlobalTreeId, startRoutesTreeId } from "./start-progress.ts";

export const withApplyProgress = <A, E, R>(input: {
  readonly events: ProgressEmitter;
  readonly plan: { readonly id: string; readonly name: string };
  readonly wave?: number;
  readonly services: ReadonlyArray<{ readonly name: unknown }>;
  readonly work: Effect.Effect<A, E, R>;
  readonly rows: (result: A) => ReadonlyArray<ServiceAddressObservation>;
}): Effect.Effect<A, E, R> => {
  const tree = makeTaskTree(input.events, {
    parentId: applyTreeId(input.wave ? `${input.plan.id}-wave-${input.wave + 1}` : input.plan.id),
    label: `Apply ${input.plan.name}`,
    children: input.services.map((service) => ({
      id: String(service.name),
      label: `Apply service ${String(service.name)}`,
    })),
    mode: "list",
  });
  return runWithTaskTree(
    tree,
    (active) =>
      Effect.gen(function* () {
        for (const service of input.services) {
          yield* active.startTask(String(service.name));
        }
        const result = yield* input.work;
        for (const service of input.rows(result)) {
          yield* active.completeTask(service.name, serviceStateSummary(service));
        }
        return result;
      }),
    {
      success: () => `${input.plan.name} applied`,
      failure: `${input.plan.name} apply failed`,
      interrupt: `${input.plan.name} apply interrupted`,
    },
  );
};

const runPrefixedPhase = <A, E, R>(
  events: ProgressEmitter,
  args: {
    readonly parentId: string;
    readonly label: string;
    readonly children: ReadonlyArray<TaskTreeChild>;
    readonly summaries: TaskTreeSummaries<A>;
    readonly work: (tree: TaskTreeController) => Effect.Effect<A, E, R>;
  },
): Effect.Effect<A, E, R> =>
  runWithTaskTree(
    makeTaskTree(events, {
      parentId: args.parentId,
      label: args.label,
      children: args.children,
      prefixChildIds: true,
    }),
    args.work,
    args.summaries,
  );

export const withGlobalStartProgress = <A, E, R>(input: {
  readonly events: ProgressEmitter;
  readonly plan: { readonly id: string; readonly name: string };
  readonly serviceIds: ReadonlyArray<string>;
  readonly work: Effect.Effect<A, E, R>;
}): Effect.Effect<A, E, R> =>
  runPrefixedPhase(input.events, {
    parentId: startGlobalTreeId(String(input.plan.id)),
    label: `Global services ${input.plan.name}`,
    children: input.serviceIds.map((id) => ({ id, label: `Start global ${id}` })),
    summaries: {
      success: () => `${input.plan.name} global services ready`,
      failure: `${input.plan.name} global services failed`,
      interrupt: `${input.plan.name} global services interrupted`,
    },
    work: Effect.fnUntraced(function* (tree) {
      for (const id of input.serviceIds) yield* tree.startTask(id);
      const result = yield* input.work;
      for (const id of input.serviceIds) yield* tree.completeTask(id);
      return result;
    }),
  });

export const withRoutesStartProgress = <A, E, R>(input: {
  readonly events: ProgressEmitter;
  readonly plan: { readonly id: string; readonly name: string };
  readonly work: Effect.Effect<A, E, R>;
}): Effect.Effect<A, E, R> =>
  runPrefixedPhase(input.events, {
    parentId: startRoutesTreeId(String(input.plan.id)),
    label: `Routes ${input.plan.name}`,
    children: [{ id: "apply", label: "Apply routes" }],
    summaries: {
      success: () => `${input.plan.name} routes applied`,
      failure: `${input.plan.name} routes failed`,
      interrupt: `${input.plan.name} routes interrupted`,
    },
    work: Effect.fnUntraced(function* (tree) {
      yield* tree.startTask("apply");
      const result = yield* input.work;
      yield* tree.completeTask("apply");
      return result;
    }),
  });
