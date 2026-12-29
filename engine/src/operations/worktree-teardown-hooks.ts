import { findAppRoot } from "@lando/landofile/discovery";
import { AppWorktreeError } from "@lando/sdk/errors";
import type { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { appliedStateTarget, teardownResolutionAtRoot } from "./applied-state-target.ts";
import { applicableTeardownHooks } from "./event-step-availability.ts";
import { prepareLandofileEventPlan, readTeardownSeed } from "./landofile-events.ts";

export const refuseWorktreeTeardownHooks = Effect.fnUntraced(function* (root: AbsolutePath) {
  if ((yield* findAppRoot()) !== root) return;
  const resolution = yield* teardownResolutionAtRoot(root, true, appliedStateTarget);
  if (resolution.kind !== "applied") return;
  const { resolved } = yield* prepareLandofileEventPlan(resolution.target, "destroy", readTeardownSeed(root));
  const applicable = applicableTeardownHooks(resolved.plan, "destroy");
  if (applicable.length !== 0)
    return yield* new AppWorktreeError({
      reason: "teardown-hooks",
      path: root,
      message: `Cannot combine app teardown and clean Git removal: ${applicable.join(", ")} hooks may change files in the worktree.`,
      remediation:
        "From the target checkout, run `lando worktree:destroy <name>` without `--remove-git-worktree`. Add `--volumes` or `--purge` only if you intend to delete data. Review and preserve any files the hooks wrote, then run `lando worktree:destroy <name> --remove-git-worktree` from another checkout.",
    });
});
