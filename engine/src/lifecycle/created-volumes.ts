import type { AbsolutePath, VolumeIdentity } from "@lando/sdk/schema";
import { Context, Effect, Ref } from "effect";

interface CreatedVolume {
  readonly identity: VolumeIdentity;
  /** An apply has already told the user about this creation. */
  readonly reported: boolean;
}

/**
 * The volumes the running operation created itself, by coordination key. An operation binds its
 * volumes once, before its hooks run, so this is how a later phase tells the exact volume an
 * ephemeral step or an earlier apply created from one that something else put there.
 */
const OperationCreatedVolumes = Context.Reference<Ref.Ref<ReadonlyMap<string, CreatedVolume>> | undefined>(
  "@lando/engine/OperationCreatedVolumes",
  { defaultValue: () => undefined },
);

/** Starts the operation's record; phases nested in an operation share the enclosing one. */
export const withCreatedVolumes = <A, E, R>(body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(OperationCreatedVolumes, (created) =>
    created !== undefined
      ? body
      : Effect.flatMap(Ref.make<ReadonlyMap<string, CreatedVolume>>(new Map()), (fresh) =>
          body.pipe(Effect.provideService(OperationCreatedVolumes, fresh)),
        ),
  );

/** Call only with an identity observed again, under the volume's lock, after its creation. */
export const rememberCreatedVolume = (identity: VolumeIdentity): Effect.Effect<void> =>
  Effect.flatMap(OperationCreatedVolumes, (created) =>
    created === undefined
      ? Effect.void
      : Ref.update(created, (map) =>
          new Map(map).set(identity.coordinationKey, { identity, reported: false }),
        ),
  );

/** The operation removed the volume, or proved it gone. */
export const forgetCreatedVolume = (coordinationKey: string): Effect.Effect<void> =>
  Effect.flatMap(OperationCreatedVolumes, (created) =>
    created === undefined
      ? Effect.void
      : Ref.update(created, (map) => new Map([...map].filter(([key]) => key !== coordinationKey))),
  );

export const createdVolumes: Effect.Effect<ReadonlyMap<string, VolumeIdentity>> = Effect.flatMap(
  OperationCreatedVolumes,
  (created) =>
    created === undefined
      ? Effect.succeed(new Map())
      : Effect.map(
          Ref.get(created),
          (map) => new Map([...map].map(([key, { identity }]) => [key, identity])),
        ),
);

/** The creations of one owner that no apply has reported yet, now counted as reported. */
export const takeUnreportedCreations = (
  ownerRoot: AbsolutePath,
): Effect.Effect<ReadonlyArray<VolumeIdentity>> =>
  Effect.flatMap(OperationCreatedVolumes, (created) =>
    created === undefined
      ? Effect.succeed([])
      : Ref.modify(created, (map) => {
          const taken = [...map].filter(
            ([, { identity, reported }]) => !reported && identity.ownerRoot === ownerRoot,
          );
          return [
            taken.map(([, { identity }]) => identity),
            new Map([
              ...map,
              ...taken.map(([key, { identity }]) => [key, { identity, reported: true }] as const),
            ]),
          ];
        }),
  );
