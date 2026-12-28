import { randomUUID } from "node:crypto";
import type { SqlSeedStateError } from "@lando/sdk/errors";
import { type SnapshotInfo, type VolumeRef, snapshotHandle } from "@lando/sdk/schema";
import { Effect, Exit, absurd } from "effect";

import { type PreparedSqlTransfer, type SqlExec, runImport } from "./actions.ts";
import { checkedSqlExecution } from "./checked-execution.ts";
import { parseCount } from "./command-input.ts";
import { countCommand } from "./families.ts";
import type { SqlRecoveryContext, SqlRecoveryDeps } from "./recovery.ts";
import { seedStateError } from "./seed-state.ts";
import { requireSeedCompatibleSnapshot } from "./snapshot-compatibility.ts";

export const executeSeed = Effect.fn("Sql.seed")(function* (
  deps: SqlRecoveryDeps & { readonly exec: SqlExec },
  context: SqlRecoveryContext,
  input: Omit<Parameters<typeof runImport>[1], "prepared"> & {
    readonly source:
      | { readonly kind: "dump"; readonly prepared: PreparedSqlTransfer }
      | { readonly kind: "snapshot"; readonly snapshot: SnapshotInfo };
    readonly store: VolumeRef;
    readonly failedSeedResetTarget?: Effect.Effect<string | undefined> | undefined;
  },
) {
  const reject = (status: SqlSeedStateError["status"]) => seedStateError(input.service, status);
  const identity = context.volumeIdentity;
  if (identity.origin !== "created" || identity.ownerRoot !== context.owner.appRoot)
    return yield* Effect.fail(reject("unknown"));
  const state = yield* deps.initialization(identity);
  const status = (yield* state.read)?.state._tag ?? "unknown";
  if (status !== "fresh") {
    const target =
      status === "failed" && input.failedSeedResetTarget !== undefined
        ? yield* input.failedSeedResetTarget
        : undefined;
    return yield* seedStateError(input.service, status, target);
  }
  const command = countCommand(input.family, input.creds);
  const counted = yield* checkedSqlExecution(deps.exec(input.service, command, input.env), {
    service: input.service,
    command,
    env: input.env,
    secrets: input.secrets,
  });
  const count = parseCount(input.family, counted.stdout);
  if (count !== 0) {
    return yield* Effect.fail(reject(status));
  }
  const source = input.source;
  if (source.kind === "snapshot") yield* requireSeedCompatibleSnapshot(source.snapshot, context);
  const operationId = randomUUID();
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      if (!(yield* state.begin(operationId))) return yield* Effect.fail(reject("in-progress"));
      const seeded = Effect.gen(function* () {
        yield* context.verifyVolume;
        return yield* source.kind === "dump"
          ? runImport(deps.exec, { ...input, prepared: source.prepared })
          : Effect.gen(function* () {
              switch (context.runtime.kind) {
                case "container": {
                  if (context.runtime.running) yield* context.runtime.suspend;
                  const quiet = yield* context.proveQuiet("replace");
                  yield* deps.restore(
                    snapshotHandle(source.snapshot),
                    { ...input.store, store: identity.nativeName },
                    { mode: "seed", beforeCommit: quiet.beforeCommit, onCommit: quiet.onCommit },
                  );
                  if (context.runtime.running) yield* context.runtime.resume;
                  return undefined;
                }
                case "retained":
                  return yield* Effect.fail(reject("unknown"));
                default:
                  return absurd<never>(context.runtime);
              }
            });
      });
      const result = yield* restore(seeded).pipe(Effect.exit);
      const finished = yield* state.finish({
        operationId,
        outcome: Exit.isSuccess(result) ? "seeded" : "failed",
      });
      if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
      if (!finished) return yield* Effect.fail(reject("unknown"));
      return result.value;
    }),
  );
});
