import { requireCheckpointNotRetiring, resolveCheckpoint } from "@lando/data-mover/checkpoints";
import { type AppPlanBase, planAppIdentity } from "@lando/sdk/schema";
import { Effect } from "effect";
import { checkpointStores, defaultCheckpointStores } from "./checkpoint-stores.ts";
import { checkpointDatabaseNames } from "./worktree-local.ts";

export const resolveWorktreeCheckpoint = Effect.fnUntraced(function* (
  source: AppPlanBase,
  reference: string,
) {
  const owner = planAppIdentity(source);
  const checkpoint = yield* resolveCheckpoint(owner, reference);
  yield* requireCheckpointNotRetiring(checkpoint);
  const stores = defaultCheckpointStores(yield* checkpointStores(source));
  const databases = checkpointDatabaseNames(source, stores, checkpoint.members);
  return { id: checkpoint.id, databases };
});
