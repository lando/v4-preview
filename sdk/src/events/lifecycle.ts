import { Schema } from "effect";

import { AppPlan } from "../schema/app-plan.ts";
import { AppRef } from "../schema/networking.ts";
import { ServiceName } from "../schema/primitives.ts";
import { Timestamp } from "./_shared.ts";

export const PreInitEvent = Schema.TaggedStruct("pre-init", {
  app: AppRef,
  timestamp: Timestamp,
}).annotate({
  description:
    "Published before pre-init hooks run for a resolved user app. This is a lifecycle initialization bracket, not a notification that a new project is being created.",
});
export type PreInitEvent = typeof PreInitEvent.Type;

export const PostInitEvent = Schema.TaggedStruct("post-init", {
  app: AppRef,
  timestamp: Timestamp,
}).annotate({
  description:
    "Published after pre-init hooks complete and before post-init hooks run. The app may be an existing project undergoing a lifecycle operation.",
});
export type PostInitEvent = typeof PostInitEvent.Type;

export const PreStartEvent = Schema.TaggedStruct("pre-start", {
  scope: Schema.Literal("app"),
  app: AppRef,
  plan: AppPlan,
  triggeredBy: Schema.String,
  services: Schema.optionalKey(Schema.Array(ServiceName)).annotate({
    description:
      "Execution services for a scoped start, including prerequisites and companions. Omitted for a whole-app start.",
  }),
  timestamp: Timestamp,
}).annotate({
  description:
    "Opening app-scope start event with the resolved plan and triggering command. An optional service list identifies the scoped start, including prerequisites and companions.",
});
export type PreStartEvent = typeof PreStartEvent.Type;

export const PostStartEvent = Schema.TaggedStruct("post-start", {
  scope: Schema.Literal("app"),
  app: AppRef,
  plan: AppPlan,
  services: Schema.optionalKey(Schema.Array(ServiceName)).annotate({
    description:
      "Execution services for a scoped start, including prerequisites and companions. Omitted for a whole-app start.",
  }),
  timestamp: Timestamp,
}).annotate({
  description:
    "Completion event for an app-scope start after readiness. Carries the resolved plan and, for a scoped start, the services included in that start.",
});
export type PostStartEvent = typeof PostStartEvent.Type;

export const PreStopEvent = Schema.TaggedStruct("pre-stop", {
  scope: Schema.Literal("app"),
  app: AppRef,
  timestamp: Timestamp,
}).annotate({
  description: "Opening event for an app-scope stop, carrying the application identity and event timestamp.",
});
export type PreStopEvent = typeof PreStopEvent.Type;

export const PostStopEvent = Schema.TaggedStruct("post-stop", {
  scope: Schema.Literal("app"),
  app: AppRef,
  timestamp: Timestamp,
}).annotate({
  description:
    "Completion event for an app-scope stop, carrying the application identity and event timestamp.",
});
export type PostStopEvent = typeof PostStopEvent.Type;

export const PreRestartEvent = Schema.TaggedStruct("pre-restart", {
  scope: Schema.Literal("app").annotate({ description: "App lifecycle scope." }),
  app: AppRef.annotate({ description: "App being restarted." }),
  plan: AppPlan.annotate({ description: "Resolved app plan." }),
  triggeredBy: Schema.String.annotate({ description: "Command that triggered the restart." }),
  timestamp: Timestamp.annotate({ description: "Time the restart bracket opened." }),
  services: Schema.optionalKey(Schema.Array(ServiceName)).annotate({
    description: "Selected services for a scoped restart. Omitted for a full-app restart.",
  }),
}).annotate({
  description:
    "Opening event for an app-scope restart, with the resolved plan, triggering command and optional selected services.",
});
export type PreRestartEvent = typeof PreRestartEvent.Type;

export const PostRestartEvent = Schema.TaggedStruct("post-restart", {
  scope: Schema.Literal("app").annotate({ description: "App lifecycle scope." }),
  app: AppRef.annotate({ description: "App being restarted." }),
  plan: AppPlan.annotate({ description: "Resolved app plan." }),
  timestamp: Timestamp.annotate({ description: "Time the restart bracket closed." }),
  services: Schema.optionalKey(Schema.Array(ServiceName)).annotate({
    description: "Selected services for a scoped restart. Omitted for a full-app restart.",
  }),
}).annotate({
  description:
    "Completion event for an app-scope restart, with the resolved plan and optional selected services. Separate stop and start events describe the inner operations.",
});
export type PostRestartEvent = typeof PostRestartEvent.Type;

export const PreRebuildEvent = Schema.TaggedStruct("pre-rebuild", {
  app: AppRef,
  timestamp: Timestamp,
}).annotate({
  description:
    "Published before the rebuild hooks and relaunch of the admitted app or selected services. The event identifies the app, not the individual services selected.",
});
export type PreRebuildEvent = typeof PreRebuildEvent.Type;

export const PostRebuildEvent = Schema.TaggedStruct("post-rebuild", {
  app: AppRef,
  timestamp: Timestamp,
}).annotate({
  description:
    "Published after the rebuild relaunch returns successfully, before post-rebuild hooks run. It identifies the app rather than reporting separate results for each service.",
});
export type PostRebuildEvent = typeof PostRebuildEvent.Type;

export const PreDestroyEvent = Schema.TaggedStruct("pre-destroy", {
  app: AppRef.annotate({ description: "Recorded app identity being torn down." }),
  evidence: Schema.Literals(["applied", "retained", "orphans", "inventory", "snapshots"]).annotate({
    description: "Primary teardown resolution basis; retained identifies an unfinished accelerated start.",
  }),
  timestamp: Timestamp.annotate({ description: "Time the destroy bracket opened, before destructive work." }),
}).annotate({
  description:
    "Opening event for application teardown, identifying the recorded app and the evidence used to resolve its resources.",
});
export type PreDestroyEvent = typeof PreDestroyEvent.Type;

export const PostDestroyEvent = Schema.TaggedStruct("post-destroy", {
  app: AppRef.annotate({ description: "Recorded app identity whose teardown completed." }),
  evidence: PreDestroyEvent.fields.evidence,
  outcome: Schema.Literals(["destroyed", "unchanged"]).annotate({
    description: "Aggregate result of the entire destroy invocation, shared by every recorded app identity.",
  }),
  timestamp: Timestamp.annotate({ description: "Time all planned teardown work completed successfully." }),
}).annotate({
  description:
    "Successful completion event for application teardown, including the recorded app, teardown evidence and aggregate outcome of destroyed or unchanged.",
});
export type PostDestroyEvent = typeof PostDestroyEvent.Type;
