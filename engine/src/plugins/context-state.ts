import { StateStoreError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import type { AbsolutePath } from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import { makePluginStateStore } from "@lando/state-store/plugin";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect } from "effect";
import { CORE_VERSION } from "../version.ts";

export * from "@lando/state-store/plugin";

export interface PluginStateContextInput {
  readonly stateStore: StateStoreShape;
  readonly pluginStateRoot: AbsolutePath | (() => Effect.Effect<AbsolutePath, StateStoreError>);
  readonly privateFileAccess: PrivateFileAccess;
}

const failingPluginStateStore = (cause: StateStoreError): PluginStateStore => {
  const fail = (operation: "open" | "withLock") =>
    Effect.fail(
      new StateStoreError({
        reason: cause.reason,
        operation,
        path: cause.path,
        cause,
        message: cause.message,
        remediation: cause.remediation,
      }),
    );
  return { open: () => fail("open"), withLock: () => fail("withLock") };
};

/** Defer root preparation to state operations, so state-independent plugin methods still work. */
export const makeContextStateStore = (input: PluginStateContextInput): PluginStateStore => {
  const makeStore = (root: AbsolutePath) =>
    makePluginStateStore(input.stateStore, root, input.privateFileAccess, { writer: CORE_VERSION });
  if (typeof input.pluginStateRoot === "string") return makeStore(input.pluginStateRoot);

  const prepare = Effect.suspend(input.pluginStateRoot).pipe(
    Effect.match({ onSuccess: makeStore, onFailure: failingPluginStateStore }),
  );
  return {
    open: (spec) => Effect.flatMap(prepare, (store) => store.open(spec)),
    withLock: (key, body, options) => Effect.flatMap(prepare, (store) => store.withLock(key, body, options)),
  };
};
