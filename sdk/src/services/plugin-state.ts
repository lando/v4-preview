import { Context, type Effect } from "effect";

import type { StateStoreError } from "../errors/index.ts";
import type { PluginStateBucketSpec } from "../plugins/index.ts";
import type { PluginStateLockOptions } from "../schema/plugin-state-lock.ts";
import type { StateBucket } from "./state-store.ts";

/**
 * Durable state and per-key advisory locks for the running plugin command.
 *
 * Lando binds this service per invocation to the command's owning plugin under
 * `<userDataRoot>/plugin-state/<plugin-id>/`. Commands open versioned buckets and
 * coordinate across processes with exclusive (default) or shared kernel locks
 * without accessing core or other-plugin state.
 */
export class PluginState extends Context.Service<
  PluginState,
  {
    readonly open: <A, I>(
      spec: PluginStateBucketSpec<A, I>,
    ) => Effect.Effect<StateBucket<A>, StateStoreError>;
    /** Hold an exclusive (default) or shared advisory lock in this plugin's namespace for the duration of the body. */
    readonly withLock: <A, E, R>(
      key: string,
      body: Effect.Effect<A, E, R>,
      options?: PluginStateLockOptions,
    ) => Effect.Effect<A, E | StateStoreError, R>;
  }
>()("@lando/core/PluginState") {}
