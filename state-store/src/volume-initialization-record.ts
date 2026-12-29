import { ServiceName, type VolumeIdentity, VolumeInitializationRecord } from "@lando/sdk/schema";
import { type StateStoreShape, type StateWrite, physicalVolumeLockKey } from "@lando/sdk/services";
import type { TransitionPlan } from "@lando/sdk/transitions";
import { Schema } from "effect";

export const VOLUME_INITIALIZATION_VERSION = 3 as const;

export const CheckpointImage = Schema.Struct({
  service: ServiceName,
  imageId: Schema.String.check(Schema.isPattern(/^(?:sha256:)?[0-9a-f]{64}$/u)),
});
export type CheckpointImage = typeof CheckpointImage.Type;

const { state, ...fields } = VolumeInitializationRecord.fields;
export const StoredVolumeInitialization = Schema.Struct({
  ...fields,
  state: Schema.Union([
    state.members[0],
    Schema.Struct({ ...state.members[1].fields, checkpointImage: Schema.optionalKey(CheckpointImage) }),
  ]),
});
export type StoredVolumeInitialization = typeof StoredVolumeInitialization.Type;

export type InitializationWrite = StateWrite<StoredVolumeInitialization | null, boolean>;
export const refusedInitializationWrite: InitializationWrite = { _tag: "Keep", result: false };

export const toInitializationWrite = (
  plan: TransitionPlan<string, StoredVolumeInitialization>,
): InitializationWrite => {
  switch (plan._tag) {
    case "Illegal":
      return refusedInitializationWrite;
    case "Keep":
      return { _tag: "Keep", result: true };
    case "Write":
      return plan.value === null
        ? { _tag: "Remove", result: true }
        : { _tag: "Set", value: plan.value, result: true };
  }
};

export const matchesInitializationIdentity = (
  current: VolumeInitializationRecord | null,
  identity: VolumeIdentity,
) =>
  current !== null &&
  current.identity.coordinationKey === identity.coordinationKey &&
  current.identity.nativeName === identity.nativeName &&
  current.identity.origin === identity.origin &&
  current.identity.generation === identity.generation &&
  current.identity.ownerRoot === identity.ownerRoot;

const migrateVolumeInitialization = (
  raw: unknown,
  fromVersion: number,
): StoredVolumeInitialization | null => {
  if (fromVersion !== 1 && fromVersion !== 2)
    throw new Error(`Unsupported volume-initialization envelope version ${fromVersion}.`);
  // v1 lacks root initialization; v1 and v2 have no pending checkpoint image.
  return Schema.decodeUnknownSync(Schema.NullOr(StoredVolumeInitialization))(raw);
};

export const openInitialization = (store: StateStoreShape, coordinationKey: string) =>
  store.open({
    root: "userData",
    namespace: "volume-initialization",
    key: `${physicalVolumeLockKey(coordinationKey)}.json`,
    schema: Schema.NullOr(StoredVolumeInitialization),
    version: VOLUME_INITIALIZATION_VERSION,
    onVersionMismatch: migrateVolumeInitialization,
    lock: "advisory",
    onCorrupt: "fail",
  });
