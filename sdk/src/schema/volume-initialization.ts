import { Schema, Struct } from "effect";

import { VolumeIdentity } from "./volume-identity.ts";

// ==== Generation-bound initialization evidence ====
export const VolumeCreationFact = Schema.Struct(
  Struct.pick(VolumeIdentity.fields, ["nativeName", "generation", "ownerRoot"]),
);
export type VolumeCreationFact = typeof VolumeCreationFact.Type;

export const VolumeInitializationPhase = Schema.Literals(["fresh", "in-progress", "seeded", "failed"]);
export type VolumeInitializationPhase = typeof VolumeInitializationPhase.Type;

export const VolumeRootInitializationPhase = Schema.Literals([
  "pending",
  "in-progress",
  "initialized",
  "failed",
]);
export type VolumeRootInitializationPhase = typeof VolumeRootInitializationPhase.Type;

export const VolumeInitializationRecord = Schema.Struct({
  identity: VolumeIdentity.annotate({
    description: "Physical generation and canonical owner of this record.",
  }),
  state: Schema.Union([
    Schema.Struct({ _tag: VolumeInitializationPhase.members[0] }),
    Schema.Struct({
      _tag: VolumeInitializationPhase.pick(["in-progress", "seeded", "failed"]),
      operationId: Schema.NonEmptyString.annotate({
        description: "Operation that claimed this generation.",
      }),
    }),
  ]).annotate({
    description: "Creation evidence or the durable outcome of its single initialization claim.",
  }),
  root: Schema.optionalKey(VolumeRootInitializationPhase).annotate({
    description:
      "Fresh-volume root ownership preparation state for this generation; absence on an earlier record means no root initialization is pending.",
  }),
  sharedRoot: Schema.optionalKey(Schema.Literal("undecided")).annotate({
    description:
      "Present only with an initialized root whose owner Podman may still change while the volume is empty: services that share it were not all starting. Ownership claims never apply to it again.",
  }),
});
export type VolumeInitializationRecord = typeof VolumeInitializationRecord.Type;
