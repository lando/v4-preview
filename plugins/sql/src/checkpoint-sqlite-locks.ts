import { mapFailures } from "@lando/sdk/command-result";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import type { SnapshotParticipantRestore, SnapshotParticipantTarget } from "@lando/sdk/plugins";
import { planAppIdentity } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { Context, Effect } from "effect";
import { sqliteCheckpointContext, sqliteCheckpointRefusal } from "./checkpoint-sqlite-context.ts";
import { lockFreshSqliteCheckpoint } from "./checkpoint-sqlite-fresh-lock.ts";
import { checkpointMember, checkpointSqlFailure } from "./checkpoint-target.ts";
import { sqliteCommandLockKey } from "./sqlite-command-lock.ts";
import { type SqliteHelperContext, runSqliteHelper, withSqliteHelper } from "./sqlite-helper.ts";
import { lockSqliteMutation } from "./sqlite-mutation-session.ts";

type TargetContext = Effect.Success<ReturnType<typeof sqliteCheckpointContext>>;
type Mutation = Effect.Success<ReturnType<typeof lockSqliteMutation>>;
type HeldLock = {
  readonly service: SnapshotParticipantTarget["service"];
} & (
  | { readonly mode: "capture" }
  | {
      readonly mode: "restore";
      readonly context: TargetContext;
      readonly verify: ReturnType<typeof verifyStopped>;
      readonly snapshotId: string;
      readonly helper: SqliteHelperContext;
      readonly mutation: Mutation;
      readonly publish?: Effect.Effect<void, SqlRecoveryUnavailableError>;
    }
);

const keyFor = (input: SnapshotParticipantTarget): string =>
  JSON.stringify([planAppIdentity(input.plan).ownerKey, input.store]);

const SQLiteLocks = Context.Reference<ReadonlyMap<string, HeldLock>>("@lando/sql/SQLiteLocks", {
  defaultValue: () => new Map(),
});

export const heldSqliteLock = (input: SnapshotParticipantTarget) =>
  SQLiteLocks.pipe(
    Effect.map((held) => {
      const entry = held.get(keyFor(input));
      return entry?.service === input.service ? entry : undefined;
    }),
  );

const verifyStopped = (context: TargetContext, containerId: string) =>
  context.deps
    .inspect()
    .pipe(
      Effect.flatMap((current) =>
        current.running || current.containerId !== containerId
          ? Effect.fail(context.refuse("The stopped SQLite container changed during the checkpoint."))
          : Effect.void,
      ),
    );

export const stoppedSqliteContainer = Effect.fnUntraced(function* (context: TargetContext) {
  const stopped = yield* context.deps.inspect();
  if (stopped.running || stopped.containerId === undefined)
    return yield* context.refuse("A stopped SQLite service container is required to borrow its mounts.");
  return { stopped, verify: verifyStopped(context, stopped.containerId) };
});

const sqliteSidecarSafety = [
  "sh",
  "-eu",
  "-c",
  'for file in "$1-wal" "$1-shm" "$1-journal"; do [ ! -L "$file" ] && { [ ! -e "$file" ] || [ -f "$file" ]; } || exit 73; done',
  "sqlite-sidecars",
] as const;

type LockRequest =
  | { readonly mode: "capture"; readonly input: SnapshotParticipantTarget }
  | {
      readonly mode: "restore";
      readonly input: SnapshotParticipantRestore;
      readonly captureRecovery: boolean;
    };

const withOneLock = <A, E, R>(request: LockRequest, body: Effect.Effect<A, E, R>) => {
  const { input } = request;
  return Effect.gen(function* () {
    const member = yield* checkpointMember(input);
    if (member.kind !== "sqlite" || (request.mode === "restore" && request.input.seed))
      return yield* checkpointSqlFailure(
        input.service,
        new Error("Checkpoint locks require a same-owner SQLite target."),
      );
    const current = yield* SQLiteLocks;
    const key = keyFor(input);
    if (current.has(key)) {
      const refuse = sqliteCheckpointRefusal(member, request.mode);
      return yield* refuse("The same SQLite file was selected more than once.");
    }
    const lockKey = sqliteCommandLockKey(planAppIdentity(input.plan), input.store);
    const underLock = (lock: HeldLock) =>
      body.pipe(Effect.provideService(SQLiteLocks, new Map(current).set(key, lock)), Effect.exit);
    // Settling a backing volume also locks unselected files whose mounts a helper cannot borrow.
    if (request.mode === "capture")
      return yield* (yield* StateStore).withLock(
        lockKey,
        underLock({ mode: "capture", service: input.service }),
      );
    const context = yield* sqliteCheckpointContext(input, member, "restore");
    const { deps } = context;
    const { stopped, verify } = yield* stoppedSqliteContainer(context);
    const {
      captureRecovery,
      input: { snapshot },
    } = request;
    const canCreate = !captureRecovery && context.directBind;
    return yield* deps.stateStore.withLock(
      lockKey,
      withSqliteHelper(
        { ...deps, inspect: () => Effect.succeed(stopped) },
        member.plannedService,
        member.target,
        (helper) =>
          Effect.scoped(
            Effect.gen(function* () {
              yield* verify;
              if (!helper.existed && !canCreate)
                return yield* new SqlRecoveryUnavailableError({
                  message: `Cannot restore missing SQLite file ${member.target.path} as part of this checkpoint.`,
                  service: input.service,
                  reason: captureRecovery
                    ? "An absent SQLite file has no data to preserve in the recovery checkpoint."
                    : "A missing SQLite file can be published under an exclusive lock only on a direct app bind.",
                  remediation: `Restore this file separately with \`lando db:restore ${snapshot.id} --service ${input.service}\`, then retry the checkpoint restore.`,
                });
              const locked = helper.existed
                ? yield* Effect.gen(function* () {
                    yield* runSqliteHelper(deps, member.target, helper, [
                      ...sqliteSidecarSafety,
                      helper.dbPath,
                    ]);
                    const mutation = yield* lockSqliteMutation({
                      sqlite: deps,
                      target: member.target,
                      helper,
                      captureRecovery,
                      holdThroughScope: true,
                    });
                    return { mutation };
                  })
                : yield* lockFreshSqliteCheckpoint({
                    deps,
                    helper,
                    target: member.target,
                    snapshot,
                  });
              const restore = underLock({
                mode: "restore",
                service: input.service,
                snapshotId: snapshot.id,
                helper,
                context,
                ...locked,
                verify,
              });
              return yield* Effect.raceFirst(restore, locked.mutation.exited);
            }),
          ),
        { mutation: canCreate ? "checkpoint-restore" : true },
      ),
    );
  }).pipe(
    Effect.scoped,
    mapFailures((cause) => checkpointSqlFailure(input.service, cause)),
    Effect.flatten,
  );
};

const withSqliteLocks = <A, E, R>(inputs: readonly LockRequest[], body: Effect.Effect<A, E, R>) =>
  inputs
    .toSorted((left, right) => {
      const a = keyFor(left.input);
      const b = keyFor(right.input);
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .reduceRight<
      Effect.Effect<
        A,
        E | SqlRecoveryUnavailableError,
        R | Effect.Services<ReturnType<typeof sqliteCheckpointContext>>
      >
    >((next, request) => withOneLock(request, next), body);

export const withSqliteCaptureLocks = <A, E, R>(
  inputs: readonly SnapshotParticipantTarget[],
  body: Effect.Effect<A, E, R>,
) =>
  withSqliteLocks(
    inputs.map((input) => ({ mode: "capture", input })),
    body,
  );

export const withSqliteRestoreLocks = <A, E, R>(
  inputs: readonly SnapshotParticipantRestore[],
  body: Effect.Effect<A, E, R>,
  captureRecovery = true,
) =>
  withSqliteLocks(
    inputs.map((input) => ({ mode: "restore", input, captureRecovery })),
    body,
  );
