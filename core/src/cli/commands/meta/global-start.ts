import type { GlobalStartResult } from "@lando/engine/operations/global-start";
import { uiVerdict, worstUiTone } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../../renderer-boundary";
import { joinServiceRows, lifecycleLine, serviceSummaryRow } from "../service-summary";
import { renderGlobalServiceRow } from "./global-common";

export const renderGlobalStartResult = (result: GlobalStartResult, ctx?: RenderContext): string => {
  const hasUnhealthy = result.servicesStarted.some(({ state }) => state === "unhealthy");
  const rows = result.servicesStarted.map((service) => serviceSummaryRow(service));
  const tone = rows.length === 0 ? "ok" : worstUiTone(rows.map((row) => row.tone ?? "info"));
  return renderUiResult(
    uiVerdict({
      title: hasUnhealthy ? `Started ${result.app}` : `Ready · ${result.app}`,
      tone,
      rows,
      footer: `${result.servicesStarted.length} ${result.servicesStarted.length === 1 ? "service" : "services"}`,
    }),
    ctx,
    () => {
      const services = joinServiceRows(result.servicesStarted.map(renderGlobalServiceRow));
      const verb = hasUnhealthy ? "started" : "ready";
      return lifecycleLine(verb, result.app, services);
    },
  );
};
