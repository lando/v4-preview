import { Schema } from "effect";
import { DeprecationNotice } from "./deprecation.ts";

// ==== App checkpoint database participant registration.

export const SnapshotParticipantContribution = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/\S/u)).annotate({
    description: "Unique id of the lazy participant for SQL server and SQLite checkpoints.",
  }),
  deprecated: Schema.optionalKey(DeprecationNotice).annotate({
    description: "Optional lifecycle notice for this contribution.",
  }),
});
export type SnapshotParticipantContribution = typeof SnapshotParticipantContribution.Type;
