import { AbsolutePath, EngineIdentity, ProviderId } from "@lando/sdk/schema";
import { type StateStoreShape, type StateWrite, physicalVolumeLockKey } from "@lando/sdk/services";
import { type TransitionEdge, defineTransitions, planTransition } from "@lando/sdk/transitions";
import { type DateTime, Effect, Schema, absurd } from "effect";
import { type ExclusiveVolumeLockHandle, verifyExclusiveVolumeLock } from "./volume-lock.ts";

export const VOLUME_PUBLICATION_VERSION = 3 as const;

const VolumePublicationState = Schema.Literals(["publishing"]);
type VolumePublicationLifecycleState = typeof VolumePublicationState.Type | "absent";

const VolumePublicationOperation = Schema.Literals([
  "import",
  "restore-archive",
  "restore-native",
  "upgrade",
]);
export type VolumePublicationOperation = typeof VolumePublicationOperation.Type;

export const VolumePublicationRecord = Schema.Struct({
  state: VolumePublicationState,
  coordinationKey: Schema.NonEmptyString,
  nativeName: Schema.NonEmptyString,
  generation: Schema.optionalKey(Schema.NonEmptyString),
  ownerRoot: Schema.optionalKey(AbsolutePath),
  engine: Schema.optionalKey(EngineIdentity),
  providerId: ProviderId,
  transactionId: Schema.NonEmptyString,
  operation: VolumePublicationOperation,
  snapshotId: Schema.optionalKey(Schema.NonEmptyString),
  startedAt: Schema.DateTimeUtcFromString,
});
export type VolumePublicationRecord = typeof VolumePublicationRecord.Type;

const edges = {
  begin: { from: ["absent", "publishing"], to: "publishing" },
  settle: { from: ["publishing"], to: "absent", settledIn: ["absent"] },
  reconcile: { from: ["publishing"], to: "absent", settledIn: ["absent"] },
  retire: { from: ["publishing"], to: "absent", settledIn: ["absent"] },
} as const satisfies Record<string, TransitionEdge<VolumePublicationLifecycleState>>;

export const transitions = defineTransitions<VolumePublicationLifecycleState>()(edges);

export interface VolumePublicationBeginInput {
  readonly nativeName: string;
  readonly generation?: string;
  readonly ownerRoot?: AbsolutePath;
  readonly engine?: EngineIdentity;
  readonly providerId: ProviderId;
  readonly transactionId: string;
  readonly operation: VolumePublicationOperation;
  readonly snapshotId?: string;
  readonly startedAt: DateTime.Utc;
}

type VolumePublicationWrite =
  | { readonly operation: "begin"; readonly input: VolumePublicationBeginInput }
  | { readonly operation: "settle"; readonly transactionId: string }
  | { readonly operation: "reconcile"; readonly engine?: EngineIdentity }
  | { readonly operation: "retire"; readonly generation?: string; readonly engine?: EngineIdentity };

type Write = StateWrite<VolumePublicationRecord | null, boolean>;
const refused: Write = { _tag: "Keep", result: false };

const meetsPreconditions = (
  current: VolumePublicationRecord | null,
  coordinationKey: string,
  write: VolumePublicationWrite,
): boolean => {
  // A later extractor can supersede a reconciled transaction, but the socket alone
  // proves neither that it reconciled this engine's data nor that this volume is gone.
  if (current?.engine && write.operation !== "settle") {
    const engine = write.operation === "begin" ? write.input.engine : write.engine;
    if (engine?.fingerprint !== current.engine.fingerprint) return false;
  }
  switch (write.operation) {
    case "begin":
      return true;
    case "settle":
      return (
        current === null ||
        (current.coordinationKey === coordinationKey && current.transactionId === write.transactionId)
      );
    case "reconcile":
      return current === null || current.coordinationKey === coordinationKey;
    case "retire":
      return (
        current === null ||
        (current.coordinationKey === coordinationKey &&
          (write.generation === undefined ||
            current.generation === undefined ||
            current.generation === write.generation))
      );
    default:
      return absurd(write);
  }
};

/**
 * Pure planner shared by the locked store and tests. A refused operation keeps
 * the record and reports `false`; a settled one reports `true` without writing.
 */
export const planVolumePublicationWrite = (
  current: VolumePublicationRecord | null,
  coordinationKey: string,
  write: VolumePublicationWrite,
): Write => {
  if (!meetsPreconditions(current, coordinationKey, write)) return refused;
  const phase: VolumePublicationLifecycleState = current === null ? "absent" : current.state;
  const plan = planTransition(transitions, write.operation, phase, (to): VolumePublicationRecord | null => {
    switch (to) {
      case "absent":
        return null;
      case "publishing":
        if (write.operation !== "begin") {
          throw new Error(
            `Unreachable volume publication target "${to}" for operation "${write.operation}".`,
          );
        }
        return {
          state: to,
          coordinationKey,
          nativeName: write.input.nativeName,
          ...(write.input.generation === undefined ? {} : { generation: write.input.generation }),
          ...(write.input.ownerRoot === undefined ? {} : { ownerRoot: write.input.ownerRoot }),
          ...(write.input.engine === undefined ? {} : { engine: write.input.engine }),
          providerId: write.input.providerId,
          transactionId: write.input.transactionId,
          operation: write.input.operation,
          ...(write.input.snapshotId === undefined ? {} : { snapshotId: write.input.snapshotId }),
          startedAt: write.input.startedAt,
        };
      default:
        return absurd(to);
    }
  });
  switch (plan._tag) {
    case "Illegal":
      return refused;
    case "Keep":
      return { _tag: "Keep", result: true };
    case "Write":
      return plan.value === null
        ? { _tag: "Remove", result: true }
        : { _tag: "Set", value: plan.value, result: true };
  }
};

const migrateVolumePublication = (raw: unknown, fromVersion: number): VolumePublicationRecord | null => {
  if (fromVersion !== 1 && fromVersion !== 2)
    throw new Error(`Unsupported volume-publication envelope version ${fromVersion}.`);
  // v2 added upgrades; v3 adds an optional engine binding. Never infer it from the current socket.
  return Schema.decodeUnknownSync(Schema.NullOr(VolumePublicationRecord))(raw);
};

const openPublication = (store: StateStoreShape, coordinationKey: string) =>
  store.open({
    root: "userData",
    namespace: "volume-publication",
    key: `${physicalVolumeLockKey(coordinationKey)}.json`,
    schema: Schema.NullOr(VolumePublicationRecord),
    version: VOLUME_PUBLICATION_VERSION,
    onVersionMismatch: migrateVolumePublication,
    lock: "advisory",
    onCorrupt: "fail",
  });

/** The usual answer is no record, so check for the file before opening it. */
export const readVolumePublication = Effect.fn("StateStore.readVolumePublication")(function* (
  store: StateStoreShape,
  coordinationKey: string,
) {
  const bucket = yield* openPublication(store, coordinationKey);
  if (!(yield* bucket.exists)) return null;
  return yield* bucket.get;
});

/** Publication record of one physical volume. Every write needs that volume's exclusive hold. */
export const volumePublication = Effect.fn("StateStore.volumePublication")(function* (
  store: StateStoreShape,
  coordinationKey: string,
) {
  const bucket = yield* openPublication(store, coordinationKey);
  const writeWithHold = (hold: ExclusiveVolumeLockHandle, write: VolumePublicationWrite) =>
    verifyExclusiveVolumeLock(hold, coordinationKey, `volume-publication.${write.operation}`).pipe(
      Effect.andThen(
        bucket.mutate((current) =>
          Effect.succeed(planVolumePublicationWrite(current, coordinationKey, write)),
        ),
      ),
    );
  return {
    begin: (hold: ExclusiveVolumeLockHandle, input: VolumePublicationBeginInput) =>
      writeWithHold(hold, { operation: "begin", input }),
    settle: (hold: ExclusiveVolumeLockHandle, transactionId: string) =>
      writeWithHold(hold, { operation: "settle", transactionId }),
    reconcile: (hold: ExclusiveVolumeLockHandle, options?: { readonly engine?: EngineIdentity }) =>
      writeWithHold(hold, { ...options, operation: "reconcile" }),
    retire: (
      hold: ExclusiveVolumeLockHandle,
      options?: { readonly generation?: string; readonly engine?: EngineIdentity },
    ) => writeWithHold(hold, { ...options, operation: "retire" }),
  };
});
