import type { GlobalStopResult } from "@lando/engine/operations/global-stop";
import type { RenderContext } from "../../renderer-boundary";
import { renderStopAppResult } from "../stop";

/** A global stop reads like an app stop, including which containers were already stopped. */
export const renderGlobalStopResult = (result: GlobalStopResult, ctx?: RenderContext): string =>
  renderStopAppResult(result, ctx);
