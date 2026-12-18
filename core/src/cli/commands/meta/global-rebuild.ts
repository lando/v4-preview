import type { GlobalRebuildResult } from "@lando/engine/operations/global-rebuild";
import { uiVerdict, worstUiTone } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../../renderer-boundary";
import { joinServiceRows, lifecycleLine, serviceSummaryRow } from "../service-summary";
import { renderGlobalServiceRow } from "./global-common";

export const renderGlobalRebuildResult = (result: GlobalRebuildResult, ctx?: RenderContext): string => {
  if (!result.materialized) {
    return renderUiResult(
      uiVerdict({
        title: "Global app not installed",
        tone: "info",
        subtitle: "nothing to rebuild",
      }),
      ctx,
      "global app is not installed",
    );
  }
  const rows = result.servicesRebuilt.map((service) => serviceSummaryRow(service));
  const tone = rows.length === 0 ? "ok" : worstUiTone(rows.map((row) => row.tone ?? "info"));
  return renderUiResult(
    uiVerdict({
      title: `Rebuilt ${result.app}`,
      tone,
      rows,
      footer: `${result.servicesRebuilt.length} ${result.servicesRebuilt.length === 1 ? "service" : "services"}`,
    }),
    ctx,
    () => {
      const services = joinServiceRows(result.servicesRebuilt.map(renderGlobalServiceRow));
      return lifecycleLine("rebuilt", result.app, services.length === 0 ? "no services" : services);
    },
  );
};
