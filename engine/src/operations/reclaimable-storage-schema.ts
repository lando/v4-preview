import { EngineIdentity, ProviderId, ReclaimableStorageItem } from "@lando/sdk/schema";
import { Schema } from "effect";

export const ReclaimableStorageScan = Schema.Struct({
  provider: ProviderId,
  status: Schema.Literals(["scanned", "skipped", "failed"]),
  reason: Schema.optionalKey(
    Schema.Literals(["unsupported", "unverified", "runtime-not-running", "observation-failed"]),
  ),
  endpoint: Schema.optionalKey(Schema.String),
  errorTag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
});
export type ReclaimableStorageScan = typeof ReclaimableStorageScan.Type;

export const RuntimeStorageRow = Schema.Struct({
  provider: ProviderId,
  engine: EngineIdentity,
  items: Schema.Array(ReclaimableStorageItem),
  totalBytes: Schema.optionalKey(Schema.Number),
  sizesPartial: Schema.optionalKey(Schema.Boolean),
  reportOnlyVolumes: Schema.Array(Schema.String),
  message: Schema.optionalKey(Schema.String),
  approval: Schema.optionalKey(Schema.String),
  approveCommand: Schema.optionalKey(Schema.String),
});
export type RuntimeStorageRow = typeof RuntimeStorageRow.Type;

export const RuntimeStorageItemOutcome = Schema.Struct({
  kind: ReclaimableStorageItem.fields.kind,
  id: Schema.String,
  outcome: Schema.Literals(["removed", "absent", "changed", "in-use", "failed"]),
  reason: Schema.optionalKey(Schema.String),
});
export type RuntimeStorageItemOutcome = typeof RuntimeStorageItemOutcome.Type;

export const RuntimeStorageOutcome = Schema.Struct({
  provider: ProviderId,
  approval: Schema.String,
  outcomes: Schema.Array(RuntimeStorageItemOutcome),
  reason: Schema.optionalKey(Schema.String),
});
export type RuntimeStorageOutcome = typeof RuntimeStorageOutcome.Type;
