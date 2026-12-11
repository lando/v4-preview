import type { GlobalRestartResult } from "@lando/engine/operations/global-lifecycle";
import { lifecycleLine, serviceRowsText } from "../service-summary";

export const renderGlobalRestartResult = (result: GlobalRestartResult): string =>
  lifecycleLine("restarted", result.app, serviceRowsText(result.servicesStarted));
