import { CORE_VERSION } from "@lando/engine/version";
import { StateStoreError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import type { BootstrapLevel } from "@lando/sdk/schema";
import { PathsService, PluginState, StateStore } from "@lando/sdk/services";
import { isSafePluginStateId, makePluginStateStore, preparePluginStateRoot } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, Result } from "effect";

const failingPluginState = (error: (operation: string) => StateStoreError): PluginStateStore => ({
  open: () => Effect.fail(error("open")),
  withLock: () => Effect.fail(error("withLock")),
});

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

  const root = yield* Effect.result(preparePluginStateRoot(pathsOption.value, pluginName));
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
    const pluginState = makePluginStateStore(storeOption.value, root.success, accessOption.value, {
      writer: CORE_VERSION,
    });
    return yield* effect.pipe(Effect.provideService(PluginState, pluginState));
  }

  return yield* PrivateFileAccessService.pipe(
    Effect.flatMap((access) =>
      effect.pipe(
        Effect.provideService(
          PluginState,
          makePluginStateStore(storeOption.value, root.success, access, { writer: CORE_VERSION }),
        ),
      ),
    ),
    Effect.provide(PrivateFileAccessService.layer),
  );
});
