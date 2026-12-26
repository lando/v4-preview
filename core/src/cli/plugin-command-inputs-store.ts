import type { GraphCommandCandidate } from "@lando/engine/plugins/contribution-graph";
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

/**
 * Not locked: the advisory lock starts PowerShell on Windows, which would hold up the command for a
 * second or more. When two writers race, the lost entry is stored again when its command next loads.
 */
const openBucket = (canonicalRoot: string) =>
  Effect.flatMap(StateStore, (store) =>
    store.open({
      root: "userCache",
      namespace: PLUGIN_COMMAND_INPUTS_NAMESPACE,
      key: pluginCommandInputsKey(canonicalRoot),
      schema: Stored,
      version: PLUGIN_COMMAND_INPUTS_VERSION,
      default: null,
      lock: "none",
      onCorrupt: "discard",
    }),
  );

/** These entries only speed up later commands, so no failure may reach the caller. */
const bestEffort = <E>(cacheRoot: string, effect: Effect.Effect<void, E, StateStore>): Effect.Effect<void> =>
  Effect.suspend(() => {
    const { roots } = makeLandoPaths({ userCacheRoot: cacheRoot, sources: { user: false, env: false } });
    return effect.pipe(Effect.provide(StateStoreLayer.layerAt(roots, { writer: CORE_VERSION })));
  }).pipe(Effect.catchCause(() => Effect.void));

/**
 * Store what loaded commands accept, unless the same content is already there. Storing on every
 * load also corrects a linked plugin whose declarations changed through a sibling workspace import:
 * its own files, and so its identity, did not change.
 */
export const recordPluginCommandInputs = (input: {
  readonly cacheRoot: string;
  readonly implementation: PluginImplementation;
  readonly specs: ReadonlyArray<
    readonly [commandId: string, spec: Parameters<typeof projectPluginCommandInputs>[0]]
  >;
}): Effect.Effect<void> => {
  const { cacheRoot, implementation } = input;
  const record = Effect.gen(function* () {
    const loaded = input.specs.map(([commandId, spec]): readonly [string, PluginCommandInputs] => [
      commandId,
      projectPluginCommandInputs(spec),
    ]);
    const unchanged = (stored: StoredPluginCommandInputs | null | undefined) => {
      const commands = currentPluginCommandInputs(stored, implementation);
      return loaded.every(([commandId, inputs]) => Bun.deepEquals(commands?.[commandId], inputs));
    };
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
                commands: {
                  ...currentPluginCommandInputs(stored, implementation),
                  ...Object.fromEntries(loaded),
                },
              },
              result: undefined,
            },
      ),
    );
  });
  return bestEffort(cacheRoot, record);
};

/** Stores what one installed plugin command accepts right after its module loaded. */
export const recordLoadedCommandInputs = Effect.fnUntraced(function* (
  candidate: Pick<GraphCommandCandidate, "id" | "loadedImplementation">,
  spec: Parameters<typeof projectPluginCommandInputs>[0],
  cacheRootOf: () => string | undefined,
) {
  const implementation = yield* Effect.promise(async () => candidate.loadedImplementation?.());
  const cacheRoot = implementation === undefined ? undefined : cacheRootOf();
  if (implementation === undefined || cacheRoot === undefined) return;
  // The command is waiting to run, so a slow disk gets only this long.
  yield* recordPluginCommandInputs({ cacheRoot, implementation, specs: [[candidate.id, spec]] }).pipe(
    Effect.timeoutOption("1 second"),
  );
});

/** Delete what a package's commands accepted, by the canonical root it had while installed. */
export const forgetPluginCommandInputs = (cacheRoot: string, canonicalRoot: string): Effect.Effect<void> =>
  bestEffort(
    cacheRoot,
    Effect.gen(function* () {
      const bucket = yield* openBucket(canonicalRoot);
      if (yield* bucket.exists) yield* bucket.remove;
    }),
  );
