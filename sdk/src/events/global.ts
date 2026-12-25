import { Schema } from "effect";

import { AppPlan } from "../schema/app-plan.ts";
import { AppRef } from "../schema/networking.ts";
import { Timestamp } from "./_shared.ts";

/**
 * Global lifecycle events. The `Global` scope is distinct from the per-app
 * `app` scope: every payload carries `scope: "global"` so subscribers can
 * filter global-app orchestration apart from per-app lifecycle. `app.id` is
 * literally `"global"`. `pre-global-start` / `post-global-start` fire for
 * every global-app start (including the warm `ensureRunning` no-op, signalled
 * by `cached: true`).
 */
export const GlobalStartTriggeredBy = Schema.Literals([
  "meta:global:start",
  "apps:poweroff",
  "ensure-running",
  "meta:setup",
]);
export type GlobalStartTriggeredBy = typeof GlobalStartTriggeredBy.Type;

export const GlobalStopTriggeredBy = Schema.Literals(["meta:global:stop", "apps:poweroff"]);
export type GlobalStopTriggeredBy = typeof GlobalStopTriggeredBy.Type;

export const PreGlobalStartEvent = Schema.TaggedStruct("pre-global-start", {
  scope: Schema.Literal("global"),
  app: AppRef,
  plan: AppPlan,
  triggeredBy: GlobalStartTriggeredBy,
  ensuringServices: Schema.Array(Schema.String),
  cached: Schema.Boolean,
  timestamp: Timestamp,
}).annotate({
  description:
    "Opening event for a global-app start, with the resolved global plan, trigger, services being ensured and whether the start is a cached no-op.",
});
export type PreGlobalStartEvent = typeof PreGlobalStartEvent.Type;

export const PostGlobalStartEvent = Schema.TaggedStruct("post-global-start", {
  scope: Schema.Literal("global"),
  app: AppRef,
  plan: AppPlan,
  cached: Schema.Boolean,
  timestamp: Timestamp,
}).annotate({
  description:
    "Completion event for a global-app start, with its resolved plan and a cached flag that identifies a warm no-op.",
});
export type PostGlobalStartEvent = typeof PostGlobalStartEvent.Type;

export const PreGlobalStopEvent = Schema.TaggedStruct("pre-global-stop", {
  scope: Schema.Literal("global"),
  app: AppRef,
  triggeredBy: GlobalStopTriggeredBy,
  timestamp: Timestamp,
}).annotate({
  description:
    "Opening event for a global-app stop, identifying the global app and the trigger for the stop.",
});
export type PreGlobalStopEvent = typeof PreGlobalStopEvent.Type;

export const PostGlobalStopEvent = Schema.TaggedStruct("post-global-stop", {
  scope: Schema.Literal("global"),
  app: AppRef,
  timestamp: Timestamp,
}).annotate({
  description: "Completion event for a global-app stop, identifying the global app and completion time.",
});
export type PostGlobalStopEvent = typeof PostGlobalStopEvent.Type;

// ============================================================================
// Global destroy brackets cover provider teardown and route cleanup.
// ============================================================================

export const PreGlobalDestroyEvent = Schema.Struct({
  _tag: Schema.tag("pre-global-destroy").annotate({
    description: "Global destroy opening event discriminator.",
  }),
  scope: Schema.Literal("global").annotate({ description: "Global lifecycle scope." }),
  app: AppRef.annotate({ description: "Global app identity being destroyed." }),
  evidence: Schema.Literals(["applied", "orphans", "owned"]).annotate({
    description:
      "Teardown evidence: an applied plan, observed orphans, or ownership inventory. Absent evidence emits no bracket.",
  }),
  volumes: Schema.Boolean.annotate({
    description: "Whether this destroy removes global service- and app-scoped data volumes.",
  }),
  purge: Schema.Boolean.annotate({
    description: "Whether --purge requested built-image removal in addition to data volumes.",
  }),
  timestamp: Timestamp.annotate({
    description: "Time the global destroy bracket opened, before destructive work.",
  }),
});
export type PreGlobalDestroyEvent = typeof PreGlobalDestroyEvent.Type;

export const PostGlobalDestroyEvent = Schema.Struct({
  _tag: Schema.tag("post-global-destroy").annotate({
    description: "Global destroy completion event discriminator.",
  }),
  scope: PreGlobalDestroyEvent.fields.scope,
  app: AppRef.annotate({ description: "Global app identity whose teardown completed." }),
  evidence: PreGlobalDestroyEvent.fields.evidence,
  volumes: PreGlobalDestroyEvent.fields.volumes,
  purge: PreGlobalDestroyEvent.fields.purge,
  outcome: Schema.Literals(["destroyed", "unchanged"]).annotate({
    description:
      "Whether provider teardown removed resources. Published only after teardown and route cleanup both succeed.",
  }),
  timestamp: Timestamp.annotate({
    description: "Time global teardown and route cleanup completed successfully.",
  }),
});
export type PostGlobalDestroyEvent = typeof PostGlobalDestroyEvent.Type;

export const PreGlobalRebuildEvent = Schema.TaggedStruct("pre-global-rebuild", {
  scope: Schema.Literal("global"),
  app: AppRef,
  plan: AppPlan,
  timestamp: Timestamp,
}).annotate({
  description: "Opening event for rebuilding the global app, carrying its identity and resolved plan.",
});
export type PreGlobalRebuildEvent = typeof PreGlobalRebuildEvent.Type;

export const PostGlobalRebuildEvent = Schema.TaggedStruct("post-global-rebuild", {
  scope: Schema.Literal("global"),
  app: AppRef,
  plan: AppPlan,
  services: Schema.Array(Schema.String),
  timestamp: Timestamp,
}).annotate({
  description:
    "Completion event for rebuilding the global app, carrying its identity, resolved plan and service list.",
});
export type PostGlobalRebuildEvent = typeof PostGlobalRebuildEvent.Type;
