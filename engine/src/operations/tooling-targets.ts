import { resolveServiceRef } from "@lando/landofile/tooling-input";
import { normalizeToolingTask } from "@lando/landofile/tooling-normalize";
import type { ToolingCompileError, ToolingInputError } from "@lando/sdk/errors";
import type { ToolingInputValues, ToolingTaskShape } from "@lando/sdk/schema";
import { Result } from "effect";

/** Refuses a task whose `service: :<flag>` gets no usable service name from its input. */
export const validateToolingTargets = (
  task: ToolingTaskShape,
  values: ToolingInputValues,
  name: string,
): Result.Result<void, ToolingCompileError | ToolingInputError> =>
  Result.gen(function* () {
    const normalized = yield* normalizeToolingTask(name, task);
    for (const step of normalized.steps) yield* resolveServiceRef(step.service, values, normalized);
    for (const [key, variable] of Object.entries(task.vars ?? {})) {
      if (typeof variable !== "object") continue;
      const service = variable.service ?? task.service;
      const target = yield* normalizeToolingTask(name, {
        cmd: "capture",
        ...(service === undefined ? {} : { service }),
        ...(task.flags === undefined ? {} : { flags: task.flags }),
        ...(task.args === undefined ? {} : { args: task.args }),
      });
      yield* resolveServiceRef(target.service, values, {
        name,
        source: { path: `tooling.${name}.vars.${key}.service`, task: name },
      });
    }
  });
