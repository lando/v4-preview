import { CORE_VERSION } from "@lando/engine/version";
import { mapFailures } from "@lando/sdk/command-result";
import { StateStoreError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import type { BootstrapLevel } from "@lando/sdk/schema";
import {
  type LandoPaths,
  PathsService,
  PluginState,
  StateStore,
  type StateStoreShape,
} from "@lando/sdk/services";
import {
  isSafePluginStateId,
  makePluginStateStore,
  preparePluginStateRoot,
  resolvePluginStateRoot,
} from "@lando/state-store/plugin";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, Result, Semaphore } from "effect";

const failingPluginState = (error: (operation: string) => StateStoreError): PluginStateStore => ({
  open: () => Effect.fail(error("open")),
  withLock: () => Effect.fail(error("withLock")),
});

/**
 * Prepare the plugin's state root (including one-time legacy state migration)
 * lazily on first `PluginState` use so plugin commands that never touch state
 * pay no async filesystem work before running, and a transient preparation
 * failure is never cached.
 */
const makeLazyPluginStateStore = (
  store: StateStoreShape,
  paths: LandoPaths,
  pluginName: string,
  access: PrivateFileAccess,
): PluginStateStore => {
  const serialize = Semaphore.makeUnsafe(1).withPermits(1);
  let ready: PluginStateStore | undefined;
  const ensureReady = (operation: "open" | "withLock"): Effect.Effect<PluginStateStore, StateStoreError> =>
    ready !== undefined
      ? Effect.succeed(ready)
      : serialize(
          Effect.suspend(() => {
            if (ready !== undefined) return Effect.succeed(ready);
            return preparePluginStateRoot(paths, pluginName).pipe(
              mapFailures(
                (error) =>
                  new StateStoreError({
                    reason: error.reason,
                    operation,
                    path: error.path,
                    cause: error,
                    message: error.message,
                    remediation: error.remediation,
                  }),
              ),
              Effect.map((preparedRoot) => {
                ready = makePluginStateStore(store, preparedRoot, access, { writer: CORE_VERSION });
                return ready;
              }),
            );
          }),
        );
  return {
    open: (spec) => ensureReady("open").pipe(Effect.flatMap((pluginState) => pluginState.open(spec))),
    withLock: (key, body, options) =>
      ensureReady("withLock").pipe(Effect.flatMap((pluginState) => pluginState.withLock(key, body, options))),
  };
};

/**
 * Bind `PluginState` for one plugin command invocation to `pluginName`'s own
 * durable-state subtree (`<userDataRoot>/plugin-state/<pluginName>/`).
 *
 * Always replaces `PluginState` in the command's fiber so no command can escape
 * its namespace or inherit another plugin's store. Unsafe plugin ids fail closed
 * with `reason: "path"`, and commands declaring `bootstrap: "none"` or running
 * without `StateStore` and `PathsService` fail closed with `reason: "io"`.
 */
export const withPluginCommandState = Effect.fnUntraced(function* <A, E, R>(
  pluginName: string,
  effect: Effect.Effect<A, E, R>,
  bootstrap?: BootstrapLevel,
): Effect.fn.Return<A, E, Exclude<R, PluginState>> {
  if (!isSafePluginStateId(pluginName)) {
    return yield* effect.pipe(
      Effect.provideService(
        PluginState,
        failingPluginState(
          (operation) =>
            new StateStoreError({
              reason: "path",
              operation,
              path: pluginName,
              message: `Plugin id ${JSON.stringify(pluginName)} cannot be mapped to an isolated plugin state directory.`,
              remediation: "Use a valid unscoped or @scope/name plugin package id without path traversal.",
            }),
        ),
      ),
    );
  }

  const storeOption = yield* Effect.serviceOption(StateStore);
  const pathsOption = yield* Effect.serviceOption(PathsService);
  if (bootstrap === "none" || Option.isNone(storeOption) || Option.isNone(pathsOption)) {
    return yield* effect.pipe(
      Effect.provideService(
        PluginState,
        failingPluginState(
          (operation) =>
            new StateStoreError({
              reason: "io",
              operation,
              path: pluginName,
              message: `Plugin ${pluginName} durable state is unavailable at this bootstrap level.`,
              remediation:
                'Declare bootstrap "minimal" or higher on the plugin command to access PluginState.',
            }),
        ),
      ),
    );
  }

  const root = resolvePluginStateRoot(pathsOption.value, pluginName);
  if (Result.isFailure(root)) {
    return yield* effect.pipe(
      Effect.provideService(
        PluginState,
        failingPluginState(
          (operation) =>
            new StateStoreError({
              reason: root.failure.reason,
              operation,
              path: root.failure.path,
              cause: root.failure,
              message: root.failure.message,
              remediation: root.failure.remediation,
            }),
        ),
      ),
    );
  }

  const accessOption = yield* Effect.serviceOption(PrivateFileAccessService);
  if (Option.isSome(accessOption)) {
    const pluginState = makeLazyPluginStateStore(
      storeOption.value,
      pathsOption.value,
      pluginName,
      accessOption.value,
    );
    return yield* effect.pipe(Effect.provideService(PluginState, pluginState));
  }

  return yield* PrivateFileAccessService.pipe(
    Effect.flatMap((access) =>
      effect.pipe(
        Effect.provideService(
          PluginState,
          makeLazyPluginStateStore(storeOption.value, pathsOption.value, pluginName, access),
        ),
      ),
    ),
    Effect.provide(PrivateFileAccessService.layer),
  );
});
