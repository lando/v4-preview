import { Schema } from "effect";

// ==== Plugin-scoped durable-state lock acquisition.

/** A finite wait for a plugin state lock; live owners are never expired. */
export const PluginStateLockOptions = Schema.Struct({
  mode: Schema.optionalKey(Schema.Literals(["exclusive", "shared"])).annotate({
    description:
      "Lock mode: `exclusive` (default) excludes all other holders; `shared` allows other readers.",
  }),
  wait: Schema.optionalKey(Schema.Literals(["brief", "operation"])).annotate({
    description:
      "Wait class: `brief` (default, 2 seconds) for a short read-modify-write, `operation` for work that can take minutes; `operation` waits up to LANDO_LOCK_TIMEOUT_MS.",
  }),
  timeoutMs: Schema.optionalKey(
    Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 600_000 }))),
  ).annotate({
    description:
      "Maximum wait in milliseconds (0–600000); overrides the wait class. Zero makes one nonblocking attempt.",
  }),
  resource: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(512)))).annotate({
    description:
      "What the lock protects, as wait notices and timeout errors name it (for example `the router configuration`).",
  }),
}).annotate({
  identifier: "PluginStateLockOptions",
  description: "Bounded acquisition options for a plugin-scoped durable-state lock.",
});
export type PluginStateLockOptions = typeof PluginStateLockOptions.Type;
