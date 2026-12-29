import {
  type VolumeIdentity,
  VolumeInitializationPhase,
  type VolumeInitializationRecord,
} from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import { type TransitionEdge, defineTransitions, planTransition } from "@lando/sdk/transitions";
import { Effect, Schema, absurd } from "effect";
import {
  CheckpointImage,
  type InitializationWrite,
  type StoredVolumeInitialization,
  matchesInitializationIdentity as matchesIdentity,
  openInitialization,
  refusedInitializationWrite as refused,
  toInitializationWrite,
} from "./volume-initialization-record.ts";
import { type ExclusiveVolumeLockHandle, verifyExclusiveVolumeLock } from "./volume-lock.ts";
import { planVolumeRootInitializationWrite } from "./volume-root-initialization.ts";

export type { CheckpointImage } from "./volume-initialization-record.ts";
export {
  planVolumeRootInitializationWrite,
  rootTransitions,
  volumeNeedsRootInitialization,
  volumeRootSettleDeferred,
} from "./volume-root-initialization.ts";

const edges = {
  "record-creation": {
    from: ["absent"],
    to: "fresh",
    settledIn: VolumeInitializationPhase.literals,
  },
  begin: { from: ["fresh"], to: "in-progress" },
  "finish-seeded": { from: ["in-progress"], to: "seeded" },
  "finish-failed": { from: ["in-progress"], to: "failed" },
  "settle-checkpoint-image": { from: ["seeded"] },
  retire: {
    from: ["fresh", "in-progress", "seeded", "failed"],
    to: "absent",
    settledIn: ["absent"],
  },
} as const satisfies Record<string, TransitionEdge<VolumeInitializationPhase | "absent">>;

export const transitions = defineTransitions<VolumeInitializationPhase | "absent">()(edges);

export type VolumeInitializationWrite =
  | { readonly operation: "record-creation"; readonly baseline: VolumeInitializationRecord | null }
  | { readonly operation: "begin"; readonly operationId: string; readonly checkpointImage?: CheckpointImage }
  | { readonly operation: "finish-seeded" | "finish-failed"; readonly operationId: string }
  | { readonly operation: "retire" };

const meetsPreconditions = (
  current: VolumeInitializationRecord | null,
  identity: VolumeIdentity,
  write: VolumeInitializationWrite,
): boolean => {
  switch (write.operation) {
    case "record-creation":
      return identity.origin === "created";
    case "begin":
      return (
        identity.origin === "created" &&
        write.operationId.length > 0 &&
        (write.checkpointImage === undefined || Schema.is(CheckpointImage)(write.checkpointImage))
      );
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
  current: StoredVolumeInitialization | null,
  identity: VolumeIdentity,
  write: VolumeInitializationWrite,
): InitializationWrite => {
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
    (to): StoredVolumeInitialization | null => {
      switch (to) {
        case "absent":
          return null;
        case "fresh":
          return { identity, state: { _tag: to }, root: "pending" };
        case "in-progress":
        case "seeded":
        case "failed": {
          if (
            write.operation !== "begin" &&
            write.operation !== "finish-seeded" &&
            write.operation !== "finish-failed"
          ) {
            throw new Error(
              `Unreachable volume initialization target "${to}" for operation "${write.operation}".`,
            );
          }
          const checkpointImage =
            write.operation === "begin"
              ? write.checkpointImage
              : current?.state._tag === "in-progress"
                ? current.state.checkpointImage
                : undefined;
          return {
            identity,
            state: {
              _tag: to,
              operationId: write.operationId,
              ...(checkpointImage === undefined ? {} : { checkpointImage }),
            },
            ...(current?.root === undefined ? {} : { root: current.root }),
            ...(current?.sharedRoot === undefined ? {} : { sharedRoot: current.sharedRoot }),
          };
        }
        default:
          return absurd(to);
      }
    },
  );
  return toInitializationWrite(plan);
};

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
    begin: (operationId: string, checkpointImage?: CheckpointImage) =>
      bucket.mutate((current) =>
        Effect.succeed(
          planVolumeInitializationWrite(current, identity, {
            operation: "begin",
            operationId,
            ...(checkpointImage === undefined ? {} : { checkpointImage }),
          }),
        ),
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
    settleCheckpointImage: (hold: ExclusiveVolumeLockHandle, expected: CheckpointImage) =>
      verifyExclusiveVolumeLock(hold, identity.coordinationKey, "settle-checkpoint-image").pipe(
        Effect.andThen(
          bucket.mutate((current): Effect.Effect<InitializationWrite> => {
            if (
              current === null ||
              current.state._tag === "fresh" ||
              !matchesIdentity(current, identity) ||
              transitions.step("settle-checkpoint-image", current.state._tag)._tag !== "Advance"
            )
              return Effect.succeed(refused);
            const { checkpointImage, ...state } = current.state;
            return Effect.succeed(
              checkpointImage === undefined
                ? { _tag: "Keep", result: true }
                : checkpointImage.service === expected.service && checkpointImage.imageId === expected.imageId
                  ? { _tag: "Set", value: { ...current, state }, result: true }
                  : refused,
            );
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
