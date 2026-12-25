import type { DestroyAppResult } from "@lando/sdk/app";
import type { TaskTreeChild } from "@lando/sdk/events";
import {
  type ProgressEmitter,
  type TaskTreeController,
  makeTaskTree,
  runWithTaskTree,
} from "@lando/sdk/task-progress";
import type { Effect } from "effect";

export const destroyTreeId = (planId: string): string => `destroy-${planId}`;

export interface DestroyProgressChildren {
  readonly fileSync: boolean;
  readonly proxy: boolean;
  readonly snapshots: boolean;
  readonly provider?: boolean;
  readonly hostProxy?: boolean;
}

export const withDestroyProgress = <A, E, R>(input: {
  readonly events: ProgressEmitter;
  readonly plan: { readonly id: string; readonly name: string };
  readonly children: DestroyProgressChildren;
  readonly outcome: (result: A) => DestroyAppResult["outcome"];
  readonly work: (tree: TaskTreeController) => Effect.Effect<A, E, R>;
}): Effect.Effect<A, E, R> => {
  const children: TaskTreeChild[] = [
    ...(input.children.fileSync ? [{ id: "file-sync", label: "Stop file sync" }] : []),
    ...(input.children.snapshots ? [{ id: "snapshots", label: "Remove snapshots" }] : []),
    ...(input.children.provider === false ? [] : [{ id: "provider", label: "Destroy services" }]),
    ...(input.children.hostProxy === false ? [] : [{ id: "host-proxy", label: "Clean host-proxy state" }]),
    ...(input.children.proxy ? [{ id: "routes", label: "Remove routes" }] : []),
  ];
  return runWithTaskTree(
    makeTaskTree(input.events, {
      parentId: destroyTreeId(String(input.plan.id)),
      label: `Destroy ${input.plan.name}`,
      children,
      prefixChildIds: true,
      mode: "list",
    }),
    input.work,
    {
      success: (result) => `${input.plan.name} ${input.outcome(result)}`,
      failure: `${input.plan.name} destroy failed`,
      interrupt: `${input.plan.name} destroy interrupted`,
    },
  );
};
