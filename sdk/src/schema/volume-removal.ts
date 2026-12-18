import { Schema } from "effect";

// ==== Volume removal receipts
// Named-volume removals a teardown actually performed, split by storage class.

const removalCount = Schema.Number.pipe(Schema.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)));

export const VolumeRemovalCounts = Schema.Struct({
  data: removalCount.annotate({ description: "Number of named data volumes actually removed." }),
  cache: removalCount.annotate({ description: "Number of named cache volumes actually removed." }),
}).annotate({
  description:
    "Named volumes a teardown actually removed, by class; a zero count means nothing of that class was removed, not that cleanup is complete.",
});
export type VolumeRemovalCounts = typeof VolumeRemovalCounts.Type;

export const noVolumesRemoved: VolumeRemovalCounts = Object.freeze({ data: 0, cache: 0 });

export const volumesRemovedAny = (counts: VolumeRemovalCounts): boolean =>
  counts.data > 0 || counts.cache > 0;

export const addVolumeRemovalCounts = (
  left: VolumeRemovalCounts,
  right: VolumeRemovalCounts,
): VolumeRemovalCounts => ({ data: left.data + right.data, cache: left.cache + right.cache });

// ==== Volume removal outcomes
// What one exact named-volume delete did under the caller's exclusive physical-volume lock.

const VolumeRemovalHolder = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  helper: Schema.optionalKey(Schema.Literal(true)),
}).annotate({
  description: "A container holding the volume; names are redacted and the list may be empty.",
});

export const VolumeRemovalOutcome = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("removed") }).annotate({
    description: "The exact expected generation was deleted.",
  }),
  Schema.Struct({ outcome: Schema.Literal("absent") }).annotate({
    description:
      "The expected generation was already gone at the recheck or the delete answered not-found.",
  }),
  Schema.Struct({ outcome: Schema.Literal("changed") }).annotate({
    description: "A volume with another generation or owner sits at that name; nothing was deleted.",
  }),
  Schema.Struct({
    outcome: Schema.Literal("in-use"),
    holders: Schema.Array(VolumeRemovalHolder),
  }).annotate({
    description:
      "The engine's final delete answer was a definitive in-use conflict, after any reclaim the provider performs; holder names are redacted and the list may be empty.",
  }),
]).annotate({ description: "What one exact named-volume delete did." });
export type VolumeRemovalOutcome = typeof VolumeRemovalOutcome.Type;
