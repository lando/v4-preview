import { listAppStorage } from "@lando/engine/operations/storage-list";
import { StorageListResult } from "@lando/sdk/schema";
import { renderStorageListResult } from "../../../commands/storage";
import type { LandoCommandSpec } from "../../../spec/command-base";

export const storageListSpec = {
  id: "app:storage:list",
  namespace: "app",
  topLevelAlias: true,
  bootstrap: "app",
  summary: "List planned storage and unused volumes without starting the runtime.",
  mcpAllowed: true,
  rendersTable: true,
  resultSchema: StorageListResult,
  run: () => listAppStorage(),
  render: renderStorageListResult,
} satisfies LandoCommandSpec<StorageListResult>;
