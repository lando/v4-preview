import type { NormalizedToolingTask } from "@lando/landofile/tooling-normalize";
import type { AppPlanBase, ToolingTaskShape } from "@lando/sdk/schema";
import type { RuntimeProviderShape, ToolingEngine } from "@lando/sdk/services";
import { Effect } from "effect";
import { activeEventStep } from "../operations/event-invocation.ts";
import { ExecutionAdmission, authorizeService, requireUnmanagedService } from "./admission.ts";

/** Check known targets before prompts and again with the chosen engine and applied user. */
export const authorizeToolingService = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  tool: string,
  name: string | undefined,
  user: string | undefined,
  receiver?: "hook" | { readonly provider: RuntimeProviderShape; readonly engine: ToolingEngine["Service"] },
) {
  if ((yield* ExecutionAdmission) === undefined) return;
  const service = Object.values(plan.services).find((item) => item.name === (name ?? plan.primaryService));
  if (!service) return yield* requireUnmanagedService;
  const target = { plan, app: plan.id, service: service.name, ...(user === undefined ? {} : { user }) };
  yield* authorizeService({
    kind: "tooling",
    tool,
    target,
    service,
    ...(receiver === "hook" ? {} : receiver),
    hook: receiver === "hook" || (yield* activeEventStep) !== undefined,
  });
});

export const preflightToolingServices = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  task: NormalizedToolingTask,
  authored: ToolingTaskShape,
  hook?: "hook",
) {
  if ((yield* ExecutionAdmission) === undefined) return;
  for (const variable of Object.values(authored.vars ?? {})) {
    if (typeof variable !== "object") continue;
    const name = variable.service ?? authored.service;
    if (name === ":host") continue;
    yield* authorizeToolingService(
      plan,
      task.name,
      name,
      variable.service === undefined ? task.user : undefined,
      hook,
    );
  }
  for (const step of task.steps) {
    const service = step.service ?? task.service;
    if (service?.kind === "host") continue;
    // A flag can select a different environment after the user has supplied input.
    if (service?.kind === "flag") return yield* requireUnmanagedService;
    yield* authorizeToolingService(plan, task.name, service?.name, step.user ?? task.user, hook);
  }
});
