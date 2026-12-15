import { Schema } from "effect";
import { AnyAppPlan } from "../schema/app-plan.ts";
import { AppRef } from "../schema/networking.ts";
import { ScratchSourceSummary } from "../schema/scratch-source.ts";
import { Timestamp } from "./_shared.ts";

// ============================================================================
// Scratch destroy brackets include standard app stop/destroy and local cleanup.
// ============================================================================

const fields = {
  scope: Schema.Literal("scratch").annotate({ description: "Scratch lifecycle scope." }),
  app: Schema.Struct({
    ...AppRef.fields,
    kind: Schema.Literal("scratch").annotate({ description: "Scratch app kind." }),
  }).annotate({
    description:
      "Scratch identity. Without a plan or registry entry, root is the isolated instance directory, never an inferred source owner.",
  }),
  plan: Schema.optionalKey(AnyAppPlan).annotate({
    description:
      "Scratch app plan used for teardown, desired when the Landofile was read and the applied record otherwise; omitted when no plan is available.",
  }),
  reason: Schema.Literals(["explicit", "scope-close", "poweroff", "gc", "acquire-failure"]).annotate({
    description:
      "Destroy initiator: explicit command, attached scope finalizer, poweroff, GC reap, or failed acquisition rollback.",
  }),
  source: Schema.optionalKey(ScratchSourceSummary).annotate({
    description: "Recorded acquisition source; omitted when the registry entry is unavailable.",
  }),
  isolate: Schema.optionalKey(Schema.Literals(["full", "baked", "cwd"])).annotate({
    description: "Recorded isolation mode; omitted for unregistered orphans.",
  }),
  shareGlobalStorage: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Recorded global-storage policy; omitted when unavailable rather than inferred.",
  }),
  detached: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Recorded detached lifetime policy; omitted for unregistered orphans.",
  }),
  retainedArtifacts: Schema.Struct({
    volumes: Schema.Boolean.annotate({ description: "Whether keep-volumes retains scratch volumes." }),
    snapshots: Schema.Literals(["none", "kept", "unknown-owner"]).annotate({
      description:
        "none: purge snapshots matching the plan owner and scratch app id; kept: keep-volumes retains snapshots; unknown-owner: no plan is available, so snapshot purge is skipped.",
    }),
  }).annotate({
    description:
      "Intended retention on pre, completed retention on post. Minimal orphan events require only scope, app, reason, retainedArtifacts and timestamp; metadata fields are optional.",
  }),
  timestamp: Timestamp.annotate({
    description: "Time this scratch destroy lifecycle boundary was published.",
  }),
};

export const PreScratchDestroyEvent = Schema.Struct({
  _tag: Schema.tag("pre-scratch-destroy").annotate({
    description: "Scratch destroy opening event discriminator.",
  }),
  ...fields,
});
export type PreScratchDestroyEvent = typeof PreScratchDestroyEvent.Type;

export const PostScratchDestroyEvent = Schema.Struct({
  _tag: Schema.tag("post-scratch-destroy").annotate({
    description:
      "Scratch destroy completion event discriminator; emitted only after registry and root cleanup succeed.",
  }),
  ...fields,
});
export type PostScratchDestroyEvent = typeof PostScratchDestroyEvent.Type;

// Start and materialization share the acquisition trigger. Stop and GC carry the
// existing teardown reason so consumers can distinguish explicit and automatic work.
const acquisitionFields = {
  ...fields,
  reason: Schema.Literal("acquire").annotate({ description: "Triggered by scratch acquisition." }),
};

export const PreScratchAcquireEvent = Schema.Struct({
  _tag: Schema.tag("pre-scratch-acquire"),
  ...acquisitionFields,
});
export type PreScratchAcquireEvent = typeof PreScratchAcquireEvent.Type;

export const PostScratchAcquireEvent = Schema.Struct({
  _tag: Schema.tag("post-scratch-acquire"),
  ...acquisitionFields,
});
export type PostScratchAcquireEvent = typeof PostScratchAcquireEvent.Type;

export const PreScratchMaterializeEvent = Schema.Struct({
  _tag: Schema.tag("pre-scratch-materialize"),
  ...acquisitionFields,
});
export type PreScratchMaterializeEvent = typeof PreScratchMaterializeEvent.Type;

export const PostScratchMaterializeEvent = Schema.Struct({
  _tag: Schema.tag("post-scratch-materialize"),
  ...acquisitionFields,
});
export type PostScratchMaterializeEvent = typeof PostScratchMaterializeEvent.Type;

export const PreScratchStartEvent = Schema.Struct({
  _tag: Schema.tag("pre-scratch-start"),
  ...acquisitionFields,
});
export type PreScratchStartEvent = typeof PreScratchStartEvent.Type;

export const PostScratchStartEvent = Schema.Struct({
  _tag: Schema.tag("post-scratch-start"),
  ...acquisitionFields,
});
export type PostScratchStartEvent = typeof PostScratchStartEvent.Type;

export const PreScratchStopEvent = Schema.Struct({
  _tag: Schema.tag("pre-scratch-stop"),
  ...fields,
});
export type PreScratchStopEvent = typeof PreScratchStopEvent.Type;

export const PostScratchStopEvent = Schema.Struct({
  _tag: Schema.tag("post-scratch-stop"),
  ...fields,
});
export type PostScratchStopEvent = typeof PostScratchStopEvent.Type;

export const PreScratchGcEvent = Schema.Struct({
  _tag: Schema.tag("pre-scratch-gc"),
  ...fields,
});
export type PreScratchGcEvent = typeof PreScratchGcEvent.Type;

export const PostScratchGcEvent = Schema.Struct({
  _tag: Schema.tag("post-scratch-gc"),
  ...fields,
});
export type PostScratchGcEvent = typeof PostScratchGcEvent.Type;
export const ScratchLifecycleEvent: Schema.Union<
  [
    typeof PreScratchDestroyEvent,
    typeof PostScratchDestroyEvent,
    typeof PreScratchAcquireEvent,
    typeof PostScratchAcquireEvent,
    typeof PreScratchMaterializeEvent,
    typeof PostScratchMaterializeEvent,
    typeof PreScratchStartEvent,
    typeof PostScratchStartEvent,
    typeof PreScratchStopEvent,
    typeof PostScratchStopEvent,
    typeof PreScratchGcEvent,
    typeof PostScratchGcEvent,
  ]
> = Schema.Union([
  PreScratchDestroyEvent,
  PostScratchDestroyEvent,
  PreScratchAcquireEvent,
  PostScratchAcquireEvent,
  PreScratchMaterializeEvent,
  PostScratchMaterializeEvent,
  PreScratchStartEvent,
  PostScratchStartEvent,
  PreScratchStopEvent,
  PostScratchStopEvent,
  PreScratchGcEvent,
  PostScratchGcEvent,
]);
