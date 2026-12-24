import {
  type PluginImplementation,
  pluginImplementationIdentity,
} from "@lando/engine/plugins/implementation-identity";
import { PLUGIN_COMMAND_INPUTS_NAMESPACE } from "@lando/engine/plugins/plugin-package-root";
import { CORE_VERSION } from "@lando/engine/version";
import { makeLandoPaths } from "@lando/paths";
import type { StateWrite } from "@lando/sdk/services";
import { StateStore } from "@lando/sdk/services";
import * as StateStoreLayer from "@lando/state-store/service";
import { Effect, Schema } from "effect";
import {
  PLUGIN_COMMAND_INPUTS_VERSION,
  type StoredPluginCommandInputs,
  currentPluginCommandInputs,
  isStoredPluginCommandInputs,
  pluginCommandInputsKey,
  readStoredPluginCommandInputs,
} from "./plugin-command-inputs-file";
import { type PluginCommandInputs, projectPluginCommandInputs } from "./plugin-command-projection";

const Stored = Schema.NullOr(Schema.declare(isStoredPluginCommandInputs));

const openBucket = (canonicalRoot: string) =>
  Effect.flatMap(StateStore, (store) =>
    store.open({
      root: "userCache",
      namespace: PLUGIN_COMMAND_INPUTS_NAMESPACE,
      key: pluginCommandInputsKey(canonicalRoot),
      schema: Stored,
      version: PLUGIN_COMMAND_INPUTS_VERSION,
      default: null,
      lock: "advisory",
      onCorrupt: "discard",
    }),
  );

/** These entries only speed up later commands, so no failure or slow disk may reach the caller. */
const bestEffort = <E>(cacheRoot: string, effect: Effect.Effect<void, E, StateStore>): Effect.Effect<void> =>
  Effect.suspend(() => {
    const { roots } = makeLandoPaths({ userCacheRoot: cacheRoot, sources: { user: false, env: false } });
    return effect.pipe(Effect.provide(StateStoreLayer.layerAt(roots, { writer: CORE_VERSION })));
  }).pipe(
    Effect.timeout("1 second"),
    Effect.catchCause(() => Effect.void),
  );

/**
 * Store what a loaded command accepts, unless the same content is already there. Storing on every
 * load also corrects a linked plugin whose declarations changed through a sibling workspace import:
 * its own files, and so its identity, did not change.
 */
export const recordPluginCommandInputs = (input: {
  readonly cacheRoot: string;
  readonly implementation: PluginImplementation;
  readonly commandId: string;
  readonly spec: Parameters<typeof projectPluginCommandInputs>[0];
}): Effect.Effect<void> => {
  const { cacheRoot, implementation, commandId } = input;
  const record = Effect.gen(function* () {
    const inputs: PluginCommandInputs = projectPluginCommandInputs(input.spec);
    const unchanged = (stored: StoredPluginCommandInputs | null | undefined) =>
      Bun.deepEquals(currentPluginCommandInputs(stored, implementation)?.[commandId], inputs);
    if (
      unchanged(
        yield* Effect.promise(() => readStoredPluginCommandInputs(cacheRoot, implementation.realpath)),
      )
    )
      return;
    // A command module loads after its package was found stable, so the files may have changed since.
    const now = yield* Effect.tryPromise(() => pluginImplementationIdentity(implementation.realpath));
    if (now.identity !== implementation.identity) return;
    const bucket = yield* openBucket(implementation.realpath);
    yield* bucket.mutate((stored) =>
      Effect.succeed<StateWrite<StoredPluginCommandInputs | null, void>>(
        unchanged(stored)
          ? { _tag: "Keep", result: undefined }
          : {
              _tag: "Set",
              value: {
                landoVersion: CORE_VERSION,
                root: implementation.realpath,
                identity: implementation.identity,
                commands: { ...currentPluginCommandInputs(stored, implementation), [commandId]: inputs },
              },
              result: undefined,
            },
      ),
    );
  });
  return bestEffort(cacheRoot, record);
};

/** Delete what a package's commands accepted, by the canonical root it had while installed. */
export const forgetPluginCommandInputs = (cacheRoot: string, canonicalRoot: string): Effect.Effect<void> =>
  bestEffort(
    cacheRoot,
    Effect.gen(function* () {
      const bucket = yield* openBucket(canonicalRoot);
      if (yield* bucket.exists) yield* bucket.remove;
    }),
  );
