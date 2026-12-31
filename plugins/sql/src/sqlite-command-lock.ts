import type { AppIdentity } from "@lando/sdk/schema";
import { physicalVolumeLockKey } from "@lando/sdk/services";

export const sqliteCommandLockKey = (owner: AppIdentity, store: string) =>
  physicalVolumeLockKey(`sql-sqlite:${owner.ownerKey}:${store}`);
