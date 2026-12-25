import type { RebuildAppResult } from "@lando/sdk/app";
import { type RenderContext, renderUiResult } from "../renderer-boundary";
import { lifecycleLine, serviceRowsText } from "./service-summary";
import { buildStartSummary, expectedCheckMessages } from "./start-result";

export const renderPlainRebuildAppResult = (result: RebuildAppResult): string =>
  [
    lifecycleLine("rebuilt", result.app, serviceRowsText(result.servicesStarted)),
    ...expectedCheckMessages(result.checks),
  ].join("\n");

export const renderRebuildAppResult = (result: RebuildAppResult, ctx?: RenderContext): string =>
  renderUiResult(buildStartSummary(result, "rebuild"), ctx, () => renderPlainRebuildAppResult(result), {
    leadingNewline: true,
  });
