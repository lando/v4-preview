import { type StateStoreShape, type StateWrite, physicalVolumeLockKey } from "@lando/sdk/services";
import { type TransitionEdge, defineTransitions, planTransition } from "@lando/sdk/transitions";
import { Effect, Schema } from "effect";
import { requireExclusiveVolumeLock } from "./volume-lock.ts";

export const DATABASE_MIGRATION_VERSION = 1 as const;

/**
 * Volumes of one native name whose data may be of another version than the server that last ran on it,
 * as coordination keys: a migration began, or a restore put other data there. While a volume is listed,
 * the applied record does not say what it holds, and a helper of a command that was killed may still
 * have the data open.
 */
export const DatabaseMigrations = Schema.NonEmptyArray(Schema.NonEmptyString);
export type DatabaseMigrations = typeof DatabaseMigrations.Type;

type MigrationPresence = "absent" | "present";

const edges = {
  record: { from: ["absent"], to: "present", settledIn: ["present"] },
  settle: { from: ["present"], to: "absent", settledIn: ["absent"] },
} as const satisfies Record<string, TransitionEdge<MigrationPresence>>;

export const transitions = defineTransitions<MigrationPresence>()(edges);

type Write = StateWrite<DatabaseMigrations | null, void>;

/** Pure planner shared by the locked store and tests. */
export const planDatabaseMigrationWrite = (
  current: DatabaseMigrations | null,
  coordinationKey: string,
  operation: keyof typeof edges,
): Write => {
  const listed: readonly string[] = current ?? [];
  const plan = planTransition(
    transitions,
    operation,
    listed.includes(coordinationKey) ? "present" : "absent",
    (to): DatabaseMigrations | null => {
      if (to === "present") return [coordinationKey, ...listed];
      const [first, ...others] = listed.filter((key) => key !== coordinationKey);
      return first === undefined ? null : [first, ...others];
    },
  );
  if (plan._tag !== "Write") return { _tag: "Keep", result: undefined };
  return plan.value === null
    ? { _tag: "Remove", result: undefined }
    : { _tag: "Set", value: plan.value, result: undefined };
};

const openMigrations = (store: StateStoreShape, nativeName: string) =>
  store.open({
    root: "userData",
    namespace: "database-migration",
    key: `${physicalVolumeLockKey(nativeName)}.json`,
    schema: Schema.NullOr(DatabaseMigrations),
    version: DATABASE_MIGRATION_VERSION,
    lock: "advisory",
    onCorrupt: "fail",
  });

/**
 * Whether a migration or restore of a volume with this native name has not been followed by a
 * successful start.
 * Asks for the name alone, so it costs a local file check and no engine call. An unreadable record
 * counts as one.
 */
export const databaseMigrationUnsettled = Effect.fn("StateStore.databaseMigrationUnsettled")(function* (
  store: StateStoreShape,
  nativeName: string,
) {
  return yield* openMigrations(store, nativeName).pipe(
    Effect.flatMap((bucket) => bucket.exists),
    Effect.catch(() => Effect.succeed(true)),
  );
});

interface MigratingVolume {
  readonly nativeName: string;
  readonly coordinationKey: string;
}

const write = Effect.fnUntraced(function* (
  store: StateStoreShape,
  { nativeName, coordinationKey }: MigratingVolume,
  operation: keyof typeof edges,
) {
  yield* requireExclusiveVolumeLock(coordinationKey, `database-migration.${operation}`);
  const bucket = yield* openMigrations(store, nativeName);
  yield* bucket.mutate((current) =>
    Effect.succeed(planDatabaseMigrationWrite(current, coordinationKey, operation)),
  );
});

/** Records that a migration or a restore is about to begin. The caller holds the volume's exclusive lock. */
export const recordDatabaseMigration = (store: StateStoreShape, volume: MigratingVolume) =>
  write(store, volume, "record");

/** Clears the record, once a server started on the data or the volume is gone. */
export const settleDatabaseMigration = (store: StateStoreShape, volume: MigratingVolume) =>
  write(store, volume, "settle");
