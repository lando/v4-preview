import { prepareSnapshotForget } from "@lando/data-mover/recovery-catalog";
import { DataTransferError } from "@lando/sdk/errors";
import { Effect, Schema } from "effect";
import { checkpointOwner, withCheckpointOwnerLock } from "./checkpoint-context.ts";

export const SnapshotForgetResult = Schema.Struct({
  id: Schema.String,
  store: Schema.String,
  app: Schema.String,
  ownerKey: Schema.String,
  digest: Schema.String,
  forgotten: Schema.Boolean,
  imageStatus: Schema.Literal("unknown"),
});
export type SnapshotForgetResult = typeof SnapshotForgetResult.Type;

export const forgetSnapshot = Effect.fn("Operations.forgetSnapshot")(function* <E, R>(
  input: { readonly store: string; readonly id: string; readonly dryRun: boolean },
  confirm: (preview: SnapshotForgetResult) => Effect.Effect<void, E, R>,
) {
  const owner = yield* checkpointOwner();
  const { info, forget } = yield* withCheckpointOwnerLock(
    owner,
    prepareSnapshotForget(owner, input.store, input.id),
  );
  const preview: SnapshotForgetResult = {
    ...info,
    forgotten: false,
    imageStatus: "unknown",
  };
  if (input.dryRun) return preview;
  yield* confirm(preview);
  yield* withCheckpointOwnerLock(
    owner,
    Effect.gen(function* () {
      const current = yield* checkpointOwner();
      if (current.appRoot !== owner.appRoot || current.ownerKey !== owner.ownerKey)
        return yield* new DataTransferError({
          operation: "forget-snapshot",
          message: "The selected app changed during confirmation.",
          remediation: "Review the snapshot again from the original app folder.",
        });
      yield* forget;
    }),
  );
  return { ...preview, forgotten: true };
});
