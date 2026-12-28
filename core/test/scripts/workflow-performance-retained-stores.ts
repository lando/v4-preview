import { rm } from "node:fs/promises";
import { basename } from "node:path";
import type { WorkflowPerformanceCommand } from "../../../scripts/workflow-performance-command.ts";

/** A sample whose cleanup failed keeps its stores on purpose; remove the ones its commands named. */
export const removeRetainedStores = async (
  commands: Iterable<Pick<WorkflowPerformanceCommand, "env">>,
): Promise<void> => {
  for (const { env } of commands)
    for (const [root, prefix] of [
      [env.XDG_RUNTIME_DIR, "lp-"],
      [env.LANDO_USER_DATA_ROOT, "ld-"],
    ] as const)
      if (root !== undefined && basename(root).startsWith(prefix))
        await rm(root, { recursive: true, force: true });
};
