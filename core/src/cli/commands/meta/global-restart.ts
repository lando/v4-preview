import type { GlobalRestartResult } from "@lando/engine/operations/global-restart";
import { uiVerdict, worstUiTone } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../../renderer-boundary";
import { lifecycleLine, serviceRowsText, serviceSummaryRow } from "../service-summary";

export const renderGlobalRestartResult = (result: GlobalRestartResult, ctx?: RenderContext): string => {
  const rows = result.servicesStarted.map((service) => serviceSummaryRow(service));
  const tone = rows.length === 0 ? "ok" : worstUiTone(rows.map((row) => row.tone ?? "info"));
  return renderUiResult(
    uiVerdict({
      title: `Restarted ${result.app}`,
      tone,
      rows,
      footer: `${result.servicesStarted.length} ${result.servicesStarted.length === 1 ? "service" : "services"}`,
    }),
    ctx,
    () => lifecycleLine("restarted", result.app, serviceRowsText(result.servicesStarted)),
  );
};
