import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { NotImplementedError, StateStoreError } from "@lando/sdk/errors";
import { withAdvisoryLock } from "@lando/state-store/lock";
import { Effect } from "effect";

/** Serialize plugin registry mutations across processes. */
export const withPluginMutationLock = Effect.fnUntraced(
  function* <A, E, R>(
    pluginsRoot: string,
    operation: string,
    body: Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E | StateStoreError, R> {
    const context = yield* Effect.context<R>();
    const root = yield* Effect.promise(async () => {
      await mkdir(pluginsRoot, { recursive: true });
      return realpath(pluginsRoot);
    });
    return yield* withAdvisoryLock(
      join(root, ".lando-plugin-mutation"),
      operation,
      Effect.provide(body, context),
      {
        resource: "installed plugins",
        wait: "operation",
      },
    );
  },
  (effect, _pluginsRoot, operation) =>
    effect.pipe(
      mapFailures((cause) =>
        cause instanceof StateStoreError
          ? new NotImplementedError({
              message: `Could not acquire the shared plugin mutation lock for ${operation}.`,
              commandId: operation,
              remediation: "Wait for the other plugin command to finish, then retry.",
            })
          : cause,
      ),
    ),
);
