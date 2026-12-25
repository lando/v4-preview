import { Schema } from "effect";

// ==== Storage reset requests
/** Which stores a reset deletes: every resettable store of the named services, or exact mounts. */
export const StorageResetScope = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("service").annotate({
      description: "Reset every resettable store of the named services.",
    }),
  }),
  Schema.Struct({
    kind: Schema.Literal("targets").annotate({
      description: "Reset exactly the stores the named services mount at these container paths.",
    }),
    targets: Schema.NonEmptyArray(Schema.String).annotate({
      description: "Container paths the named services mount a whole data volume at.",
    }),
  }),
]).annotate({ description: "Which stores a storage reset selects." });
export type StorageResetScope = typeof StorageResetScope.Type;

export const StorageResetApproval = Schema.Struct({
  stores: Schema.Array(Schema.String).annotate({ description: "Native volume names approved for deletion." }),
  holders: Schema.Array(Schema.String).annotate({
    description: "Every service approved for explicit container removal, including named services.",
  }),
}).annotate({ description: "The stores and holder services approved for a storage reset." });
export type StorageResetApproval = typeof StorageResetApproval.Type;

export const StorageResetRequest = Schema.Struct({
  scope: StorageResetScope.annotate({ description: "Stores this reset selects." }),
  approved: Schema.optionalKey(StorageResetApproval),
}).annotate({
  description: "The scope and optional approval for `lando storage:reset` or `app.storage.reset`.",
});
export type StorageResetRequest = typeof StorageResetRequest.Type;
