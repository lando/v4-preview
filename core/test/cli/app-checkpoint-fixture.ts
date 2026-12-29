import {
  AppCheckpointInfo,
  type AppCheckpointListResult,
  type AppCheckpointRemovalResult,
  type AppCheckpointRestoreResult,
  appIdentityKey,
} from "@lando/sdk/schema";
import { Schema } from "effect";

// The owner key and each snapshot address must agree with the manifest, not be sampled independently.
const appRoot = "/shop";
const ownerKey = appIdentityKey("owner", appRoot);
const dataName = "shop";
const store = "uploads";
export const checkpoint = Schema.decodeUnknownSync(AppCheckpointInfo)({
  id: "2144d2f4-c53d-4fbb-8263-ba513782ec2a",
  owner: { appRoot, ownerKey },
  dataName,
  createdAt: "2026-08-15T00:00:00Z",
  recoveryReason: "manual",
  note: "migration\n\u001b[2Jpassword=private-value",
  members: [
    {
      service: "web",
      store,
      handle: { ownerKey, id: "snapshot", store: { app: dataName, store } },
    },
  ],
} satisfies typeof AppCheckpointInfo.Encoded);

export const checkpointList: AppCheckpointListResult = { checkpoints: [checkpoint] };
export const checkpointRestore: AppCheckpointRestoreResult = { checkpoint, restored: [store] };
const removal: AppCheckpointRemovalResult = { removed: [checkpoint.id] };

export const checkpointCases = new Map<
  string,
  AppCheckpointInfo | AppCheckpointListResult | AppCheckpointRestoreResult | AppCheckpointRemovalResult
>([
  ["app:checkpoint:create", checkpoint],
  ["app:checkpoint:list", checkpointList],
  ["app:checkpoint:restore", checkpointRestore],
  ["app:checkpoint:remove", removal],
  ["app:checkpoint:prune", removal],
]);
