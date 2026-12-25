import { appConfigLint } from "../operations/app-config-lint.ts";
import { destroyAppForTarget } from "../operations/destroy.ts";
import { execApp } from "../operations/exec.ts";
import { infoApp } from "../operations/info.ts";
import { logsAppForTarget } from "../operations/logs.ts";
import { previewAppChanges } from "../operations/preview-changes.ts";
import { rebuildApp } from "../operations/rebuild.ts";
import {
  appPull,
  appPush,
  appRemoteAdd,
  appRemoteEnvList,
  appRemoteList,
  appRemoteRemove,
  appRemoteSetup,
  appRemoteTest,
} from "../operations/remote.ts";
import { restartApp } from "../operations/restart.ts";
import { appShareForTarget, appShareListForTarget, appShareStop } from "../operations/share.ts";
import { startAppForTarget } from "../operations/start.ts";
import { stopAppForTarget } from "../operations/stop.ts";
import { listAppStorage } from "../operations/storage-list.ts";
import { pruneAppStorage } from "../operations/storage-prune.ts";
import { resetAppStorage } from "../operations/storage-reset-app.ts";
import { runTooling } from "../operations/tooling.ts";

export const appOperations = {
  startApp: startAppForTarget,
  stopApp: stopAppForTarget,
  previewAppChanges,
  restartApp,
  rebuildApp,
  listAppStorage,
  pruneAppStorage,
  resetAppStorage,
  destroyApp: destroyAppForTarget,
  infoApp,
  execApp,
  runTooling,
  logsApp: logsAppForTarget,
  appConfigLint,
  appPull,
  appPush,
  appRemoteList,
  appRemoteAdd,
  appRemoteRemove,
  appRemoteTest,
  appRemoteSetup,
  appRemoteEnvList,
  appShare: appShareForTarget,
  appShareList: appShareListForTarget,
  appShareStop,
} as const;

export type AppOperations = typeof appOperations;
