import {
  type VolumeIdentity,
  VolumeInitializationPhase,
  VolumeInitializationRecord,
  type VolumeRootInitializationPhase,
} from "@lando/sdk/schema";
import { type StateStoreShape, type StateWrite, physicalVolumeLockKey } from "@lando/sdk/services";
import { type TransitionEdge, defineTransitions, planTransition } from "@lando/sdk/transitions";
import { Effect, Schema, absurd } from "effect";

export const VOLUME_INITIALIZATION_VERSION = 2 as const;

const edges = {
  "record-creation": {
    from: ["absent"],
    to: "fresh",
    settledIn: VolumeInitializationPhase.literals,
  },
  begin: { from: ["fresh"], to: "in-progress" },
  "finish-seeded": { from: ["in-progress"], to: "seeded" },
  "finish-failed": { from: ["in-progress"], to: "failed" },
  retire: {
    from: ["fresh", "in-progress", "seeded", "failed"],
    to: "absent",
    settledIn: ["absent"],
  },
} as const satisfies Record<string, TransitionEdge<VolumeInitializationPhase | "absent">>;

export const transitions = defineTransitions<VolumeInitializationPhase | "absent">()(edges);

/**
 * `deferred` is stored as an `initialized` root plus `sharedRoot`, so every reader that does not
 * know it, older releases included, sees a settled root and never re-owns the volume.
 */
type VolumeRootPhase = VolumeRootInitializationPhase | "deferred";

const rootEdges = {
  "begin-root": { from: ["pending", "in-progress", "failed"], to: "in-progress" },
  "finish-root": { from: ["in-progress"], to: "initialized", settledIn: ["initialized"] },
  "fail-root": { from: ["in-progress"], to: "failed" },
  "skip-root": {
    from: ["pending", "in-progress", "failed", "deferred"],
    to: "initialized",
    settledIn: ["initialized"],
  },
  "defer-root": { from: ["pending", "in-progress", "failed"], to: "deferred", settledIn: ["deferred"] },
} as const satisfies Record<string, TransitionEdge<VolumeRootPhase>>;

export const rootTransitions = defineTransitions<VolumeRootPhase>()(rootEdges);

export type VolumeInitializationWrite =
  | { readonly operation: "record-creation"; readonly baseline: VolumeInitializationRecord | null }
  | { readonly operation: "begin" | "finish-seeded" | "finish-failed"; readonly operationId: string }
  | { readonly operation: "retire" };

export type VolumeRootInitializationWrite = {
  readonly operation: "begin-root" | "finish-root" | "fail-root" | "skip-root" | "defer-root";
};

const matchesIdentity = (current: VolumeInitializationRecord | null, identity: VolumeIdentity) =>
  current !== null &&
  current.identity.coordinationKey === identity.coordinationKey &&
  current.identity.nativeName === identity.nativeName &&
  current.identity.origin === identity.origin &&
  current.identity.generation === identity.generation &&
  current.identity.ownerRoot === identity.ownerRoot;

/**
 * True when `record` proves this Lando-created volume generation still needs
 * fresh-volume root initialization (including retry after interruption or
 * failure). Absent records, adopted volumes, and v1 records without `root`
 * return false.
 */
export const volumeNeedsRootInitialization = (
  record: VolumeInitializationRecord | null,
  identity: VolumeIdentity | undefined,
): boolean =>
  identity !== undefined &&
  identity.origin === "created" &&
  matchesIdentity(record, identity) &&
  record !== null &&
  record.root !== undefined &&
  record.root !== "initialized";

/** True when only a settle that keeps the current owner may still run for this volume generation. */
export const volumeRootSettleDeferred = (
  record: VolumeInitializationRecord | null,
  identity: VolumeIdentity,
): boolean => matchesIdentity(record, identity) && record?.sharedRoot === "undecided";

type Write = StateWrite<VolumeInitializationRecord | null, boolean>;
const refused: Write = { _tag: "Keep", result: false };

const meetsPreconditions = (
  current: VolumeInitializationRecord | null,
  identity: VolumeIdentity,
  write: VolumeInitializationWrite,
): boolean => {
  switch (write.operation) {
    case "record-creation":
      return identity.origin === "created";
    case "begin":
      return identity.origin === "created" && write.operationId.length > 0;
    case "finish-seeded":
    case "finish-failed":
      return (
        write.operationId.length > 0 &&
        current !== null &&
        "operationId" in current.state &&
        current.state.operationId === write.operationId
      );
    case "retire":
      return current === null || matchesIdentity(current, identity);
    default:
      return absurd(write);
  }
};

/** A record for a different generation was replaced since this claim's baseline read. */
const baselineDrifted = (
  current: VolumeInitializationRecord | null,
  identity: VolumeIdentity,
  baseline: VolumeInitializationRecord | null,
): boolean =>
  current?.identity.generation === identity.generation ||
  current?.identity.generation !== baseline?.identity.generation ||
  current?.identity.ownerRoot !== baseline?.identity.ownerRoot;

/**
 * Pure claim planner shared by the locked store and in-memory ports. A refused
 * operation keeps the record and reports `false`; a settled one reports `true`.
 */
export const planVolumeInitializationWrite = (
  current: VolumeInitializationRecord | null,
  identity: VolumeIdentity,
  write: VolumeInitializationWrite,
): Write => {
  if (!meetsPreconditions(current, identity, write)) return refused;
  if (
    write.operation === "record-creation" &&
    !matchesIdentity(current, identity) &&
    baselineDrifted(current, identity, write.baseline)
  )
    return refused;
  const phase = matchesIdentity(current, identity) ? (current?.state._tag ?? "absent") : "absent";
  const plan = planTransition(
    transitions,
    write.operation,
    phase,
    (to): VolumeInitializationRecord | null => {
      switch (to) {
        case "absent":
          return null;
        case "fresh":
          return { identity, state: { _tag: to }, root: "pending" };
        case "in-progress":
        case "seeded":
        case "failed":
          if (
            write.operation !== "begin" &&
            write.operation !== "finish-seeded" &&
            write.operation !== "finish-failed"
          ) {
            throw new Error(
              `Unreachable volume initialization target "${to}" for operation "${write.operation}".`,
            );
          }
          return {
            identity,
            state: { _tag: to, operationId: write.operationId },
            ...(current?.root === undefined ? {} : { root: current.root }),
            ...(current?.sharedRoot === undefined ? {} : { sharedRoot: current.sharedRoot }),
          };
        default:
          return absurd(to);
      }
    },
  );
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

/**
 * Pure planner for fresh-volume root initialization transitions. Preserves the
 * data-seeding `state` untouched, requires an existing verified `created`
 * record for the same generation, and treats earlier v1 records without `root`
 * as already `"initialized"`.
 */
export const planVolumeRootInitializationWrite = (
  current: VolumeInitializationRecord | null,
  identity: VolumeIdentity,
  write: VolumeRootInitializationWrite,
): Write => {
  if (identity.origin !== "created" || !matchesIdentity(current, identity) || current === null) {
    return refused;
  }
  const { sharedRoot, ...record } = current;
  const rootPhase: VolumeRootPhase =
    sharedRoot === "undecided" ? "deferred" : (current.root ?? "initialized");
  const plan = planTransition(
    rootTransitions,
    write.operation,
    rootPhase,
    (to): VolumeInitializationRecord =>
      to === "deferred"
        ? { ...record, root: "initialized", sharedRoot: "undecided" }
        : { ...record, root: to },
  );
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

const migrateVolumeInitialization = (
  raw: unknown,
  fromVersion: number,
): VolumeInitializationRecord | null => {
  if (fromVersion !== 1) {
    throw new Error(`Unsupported volume-initialization envelope version ${fromVersion}.`);
  }
  // v1 records predate root-initialization tracking; keep `root` absent so
  // existing volumes are treated as already initialized and never re-owned.
  return Schema.decodeUnknownSync(Schema.NullOr(VolumeInitializationRecord))(raw);
};

const openInitialization = (store: StateStoreShape, coordinationKey: string) =>
  store.open({
    root: "userData",
    namespace: "volume-initialization",
    key: `${physicalVolumeLockKey(coordinationKey)}.json`,
    schema: Schema.NullOr(VolumeInitializationRecord),
    version: VOLUME_INITIALIZATION_VERSION,
    onVersionMismatch: migrateVolumeInitialization,
    lock: "advisory",
    onCorrupt: "fail",
  });

export const readVolumeInitialization = Effect.fn("StateStore.readVolumeInitialization")(function* (
  store: StateStoreShape,
  coordinationKey: string,
) {
  return yield* (yield* openInitialization(store, coordinationKey)).get;
});

/** Only the engine's verified creation-result consumer may call recordCreation. */
export const volumeInitialization = Effect.fn("StateStore.volumeInitialization")(function* (
  store: StateStoreShape,
  identity: VolumeIdentity,
) {
  const bucket = yield* openInitialization(store, identity.coordinationKey);
  const baseline = yield* bucket.get;
  return {
    read: bucket.get.pipe(Effect.map((current) => (matchesIdentity(current, identity) ? current : null))),
    recordCreation: bucket.mutate((current) =>
      Effect.succeed(
        planVolumeInitializationWrite(current, identity, { operation: "record-creation", baseline }),
      ),
    ),
    begin: (operationId: string) =>
      bucket.mutate((current) =>
        Effect.succeed(planVolumeInitializationWrite(current, identity, { operation: "begin", operationId })),
      ),
    finish: (input: { readonly operationId: string; readonly outcome: "seeded" | "failed" }) =>
      bucket.mutate((current) =>
        Effect.succeed(
          planVolumeInitializationWrite(current, identity, {
            operation: `finish-${input.outcome}`,
            operationId: input.operationId,
          }),
        ),
      ),
    beginRoot: bucket.mutate((current) =>
      Effect.succeed(planVolumeRootInitializationWrite(current, identity, { operation: "begin-root" })),
    ),
    finishRoot: bucket.mutate((current) =>
      Effect.succeed(planVolumeRootInitializationWrite(current, identity, { operation: "finish-root" })),
    ),
    failRoot: bucket.mutate((current) =>
      Effect.succeed(planVolumeRootInitializationWrite(current, identity, { operation: "fail-root" })),
    ),
    skipRoot: bucket.mutate((current) =>
      Effect.succeed(planVolumeRootInitializationWrite(current, identity, { operation: "skip-root" })),
    ),
    deferRoot: bucket.mutate((current) =>
      Effect.succeed(planVolumeRootInitializationWrite(current, identity, { operation: "defer-root" })),
    ),
    retire: bucket.mutate((current) =>
      Effect.succeed(planVolumeInitializationWrite(current, identity, { operation: "retire" })),
    ),
  };
});
