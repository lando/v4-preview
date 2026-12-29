import { type AppCheckpointInfo, appIdentityKey } from "@lando/sdk/schema";

const appRoot = "/tmp/lando-app";
const ownerKey = appIdentityKey("owner", appRoot);
const checkpoint = {
  id: "4cdd896e-12e7-439d-8f62-cbc323dd4930",
  owner: { appRoot, ownerKey },
  dataName: "alpha",
  createdAt: "2026-06-14T00:00:00.000Z",
  recoveryReason: "manual",
  members: [
    {
      service: "database",
      store: "database-data",
      handle: {
        ownerKey,
        id: "before-change",
        store: { app: "alpha", store: "database-data" },
      },
    },
  ],
} satisfies typeof AppCheckpointInfo.Encoded;

export const checkpointContractFixtures = {
  AppCheckpointInfo: checkpoint,
  AppCheckpointListResult: { checkpoints: [checkpoint] },
  AppCheckpointRestoreResult: { checkpoint, restored: ["database-data"] },
  AppCheckpointRemovalResult: { removed: [checkpoint.id] },
};
