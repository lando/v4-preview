import type { GlobalStatusResult } from "@lando/engine/operations/global-status";

export {
  type GlobalStatusOptions,
  type GlobalStatusResult,
  GlobalStatusResultSchema,
  globalStatus,
} from "@lando/engine/operations/global-status";

import { linkKnownHttpUrls } from "@lando/renderer/console-layout";
import { type UiDocument, uiList, uiRows, uiSection, worstUiTone } from "@lando/sdk/ui";
import {
  type RenderContext,
  contextAllowsHyperlinks,
  isDecoratedContext,
  renderUiResult,
} from "../../renderer-boundary";
import {
  addressFields,
  appNetworkText,
  hostAddressValue,
  plainRoutePatternRows,
  unambiguousHostHttpUrls,
} from "../connection-summary";
import { countLabel } from "../panel-counts";
import { INFO_STATUS_TONES, summaryToneFromTable } from "../service-summary";

const globalStatusTone = summaryToneFromTable(INFO_STATUS_TONES, "info");

export const buildGlobalStatusSummary = (result: GlobalStatusResult): UiDocument => {
  const rows = result.services.map((service) => ({
    label: service.service,
    tone: globalStatusTone(service.status),
    value: service.status,
    fieldLayout: "aligned" as const,
    fields: [
      { label: "desired", value: service.desired },
      ...(service.policy?.reasons.length
        ? [{ label: "reason", value: service.policy.reasons.join(", ") }]
        : []),
      ...(service.pending.length === 0
        ? []
        : [{ label: "pending", value: service.pending.map((work) => work.phase).join(", ") }]),
      { label: "type", value: service.type },
      { label: "provider", value: service.provider },
      ...addressFields(service),
    ],
  }));
  const notes = [
    ...result.diagnostics,
    ...result.pending.map((work) => `${work.phase}: ${work.message}`),
    ...(result.materialized ? [] : ["Global configuration is not materialized."]),
  ];
  const subtitle = [
    ...(result.app === "global" ? [] : [result.app]),
    ...(result.policyState === "available" ? [] : [`policy ${result.policyState}`]),
    ...(result.runtimeState === "available" ? [] : [`runtime ${result.runtimeState}`]),
  ];
  const footer = [];
  if (rows.length > 0) footer.push(countLabel(rows.length, "service"));
  if (result.pending.length > 0)
    footer.push(countLabel(result.pending.length, "pending reconciliation phase"));
  return {
    title: "Global app",
    ...(subtitle.length === 0 ? {} : { subtitle: subtitle.join(" · ") }),
    tone: rows.length === 0 ? "info" : worstUiTone(rows.map((row) => row.tone)),
    sections: [
      uiSection("Services", [
        uiRows(rows, { empty: "No global services are known." }),
        ...(notes.length === 0 ? [] : [uiList(notes, { style: "bullet" })]),
      ]),
    ],
    ...(footer.length === 0 ? {} : { footer: footer.join(" · ") }),
  };
};

export const renderGlobalStatusResult = (
  result: GlobalStatusResult,
  _format: "json" | "table" = "table",
  ctx?: RenderContext,
): string => {
  void _format;
  const text = renderUiResult(buildGlobalStatusSummary(result), ctx, () => {
    const rows = result.services.flatMap((service) => [
      `${service.service}\t${service.desired}\t${service.status}\t${service.pending.map((work) => work.phase).join(",") || "-"}\t${hostAddressValue(service)}\t${appNetworkText(service) || "-"}`,
      ...plainRoutePatternRows(service),
    ]);
    return [
      `app\t${result.app}`,
      `policy\t${result.policyState}\truntime\t${result.runtimeState}`,
      ...(result.materialized ? [] : ["Global configuration is not materialized."]),
      ...result.diagnostics,
      ...result.pending.map((work) => `${work.phase}: ${work.message}`),
      ...(rows.length === 0
        ? ["(no services)"]
        : ["service\tdesired\tstate\tpending\tHost\tApp Network", ...rows]),
    ].join("\n");
  });
  return isDecoratedContext(ctx) && contextAllowsHyperlinks(ctx)
    ? linkKnownHttpUrls(text, unambiguousHostHttpUrls(result.services))
    : text;
};
