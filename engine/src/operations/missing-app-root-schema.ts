import { AbsolutePath, AppId, EngineIdentity, ProviderId } from "@lando/sdk/schema";
import { Schema } from "effect";
import { PendingStart } from "./accelerated-start-record.ts";

/** An engine that still holds a root's records, so this engine's silence is not absence. */
export const ForeignEngineHolding = Schema.Struct({
  providerId: ProviderId,
  recorded: EngineIdentity,
  current: Schema.optionalKey(EngineIdentity),
});
export type ForeignEngineHolding = typeof ForeignEngineHolding.Type;

const RecoveryInventory = Schema.Struct({
  checkpoints: Schema.Array(Schema.String),
  pendingRemovals: Schema.Array(Schema.String),
  snapshots: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      store: Schema.String,
      sizeBytes: Schema.Number,
      provider: Schema.optionalKey(Schema.String),
    }),
  ),
  approval: Schema.String,
  approveCommand: Schema.String,
});

export const MissingAppRoot = Schema.Struct({
  root: AbsolutePath,
  apps: Schema.Array(AppId),
  providers: Schema.Array(ProviderId),
  appliedState: Schema.Boolean,
  runtimeObserved: Schema.Boolean,
  fileSyncCopiesRemovable: Schema.Boolean,
  services: Schema.Array(Schema.String),
  dataVolumes: Schema.Array(Schema.String),
  cacheVolumes: Schema.Array(Schema.String),
  journals: Schema.Array(PendingStart),
  ownershipMembers: Schema.Array(Schema.String).annotate({
    description:
      "Provider ownership-inventory members recorded for this root, as kind:name, whether or not the runtime still lists them.",
  }),
  workerState: Schema.Boolean.annotate({
    description: "Host-proxy or agent worker state is recorded for this root.",
  }),
  appCaches: Schema.Boolean.annotate({
    description:
      "App caches, shell history, worker logs, config upgrade choices, or an unfinished config update may remain for this root; a provider-scoped run keeps and does not report them.",
  }),
  dataIdentity: Schema.Boolean.annotate({
    description:
      "A data-identity record names this root; it is kept in provider-scoped runs or when data volumes are kept.",
  }),
  recovery: Schema.optionalKey(RecoveryInventory).annotate({
    description:
      "Owner-verified checkpoints and snapshots. The approval removes only this folder's listed recovery data.",
  }),
  foreignOnly: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Every provider that recorded this root and could be classified reports a foreign engine.",
  }),
  unverifiedProviders: Schema.optionalKey(Schema.Array(ProviderId)).annotate({
    description:
      "Providers whose records for this root could not be classified, so no command may claim them.",
  }),
  foreignEngines: Schema.optionalKey(Schema.Array(ForeignEngineHolding)).annotate({
    description:
      "Engines that recorded this root. Their resources are reported, never removed, while the connected engine cannot verify them.",
  }),
});
export type MissingAppRoot = typeof MissingAppRoot.Type;

export const MissingRootScan = Schema.Struct({
  providerId: ProviderId,
  runtimeObserved: Schema.Boolean,
  recordedState: Schema.Boolean,
  message: Schema.String,
  complete: Schema.Boolean,
  errorTag: Schema.optionalKey(Schema.String),
  remediation: Schema.optionalKey(Schema.String),
});
export type MissingRootScan = typeof MissingRootScan.Type;

/** A durable app record a missing-root sweep could not read, so it proved nothing about its root. */
export const UnreadableRootRecord = Schema.Struct({
  path: Schema.String,
  kind: Schema.Literals(["worker-state", "data-identity", "recovery", "config-upgrades"]),
  message: Schema.String,
  remediation: Schema.String,
});
export type UnreadableRootRecord = typeof UnreadableRootRecord.Type;
