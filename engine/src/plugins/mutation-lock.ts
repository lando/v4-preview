import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { PluginOperationError, StateStoreError, causeMessage } from "@lando/sdk/errors";
import { withAdvisoryLockUsing } from "@lando/state-store/lock";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option } from "effect";

const lockCommandId = (operation: string): string => {
  switch (operation) {
    case "plugin:install":
      return "meta:plugin:add";
    case "plugin:remove":
      return "meta:plugin:remove";
    case "plugin:link":
      return "meta:plugin:link";
    case "plugin:unlink":
      return "meta:plugin:unlink";
    default:
      return operation;
  }
};

/** Serialize plugin registry mutations across processes. */
export const withPluginMutationLock = Effect.fnUntraced(function* <A, E, R>(
  pluginsRoot: string,
  operation: string,
  body: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | PluginOperationError, R> {
  const commandId = lockCommandId(operation);
  const ambientAccess = yield* Effect.serviceOption(PrivateFileAccessService);
  const privateFileAccess = Option.isSome(ambientAccess)
    ? ambientAccess.value
    : yield* PrivateFileAccessService.pipe(Effect.provide(PrivateFileAccessService.layer));
  const context = yield* Effect.context<R>();
  const root = yield* Effect.tryPromise({
    try: async () => {
      await mkdir(pluginsRoot, { recursive: true, mode: 0o755 });
      return realpath(pluginsRoot);
    },
    catch: (cause) =>
      new PluginOperationError({
        message: `Could not prepare the plugins root ${pluginsRoot}: ${causeMessage(cause)}`,
        commandId,
        reason: "io",
        remediation: "Check permissions and directory state for the plugins root, then retry.",
      }),
  });
  // Capture body's Exit inside the advisory lock so inner StateStoreErrors are not
  // misattributed to lock acquisition failure.
  const exit = yield* withAdvisoryLockUsing(privateFileAccess, {
    resource: "installed plugins",
    wait: "operation",
  })(join(root, ".lando-plugin-mutation"), operation, Effect.exit(Effect.provide(body, context))).pipe(
    mapFailures((cause) =>
      cause instanceof StateStoreError
        ? new PluginOperationError({
            message: `Could not acquire the shared plugin mutation lock for ${commandId}.`,
            commandId,
            reason: "lock",
            remediation: "Wait for the other plugin command to finish, then retry.",
          })
        : cause,
    ),
  );
  return yield* exit;
});
