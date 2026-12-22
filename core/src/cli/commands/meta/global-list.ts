import type { GlobalListResult } from "@lando/engine/operations/global-list";
import { type UiDocument, uiList, uiRows, uiSection } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../../renderer-boundary";

const buildGlobalListSummary = (result: GlobalListResult): UiDocument => {
  const rows = result.services.map((service) => ({
    label: service.id,
    tone:
      service.state === "enabled"
        ? ("ok" as const)
        : service.state === "disabled"
          ? ("skipped" as const)
          : ("warn" as const),
    value: service.state,
    fieldLayout: "aligned" as const,
    fields: [
      { label: "plugin", value: service.plugin },
      { label: "policy", value: service.source },
      ...(service.reasons.length === 0 ? [] : [{ label: "reason", value: service.reasons.join(", ") }]),
      { label: "commands", value: service.commands.length === 0 ? "none" : service.commands.join(", ") },
      ...(service.summary === undefined ? [] : [{ label: "summary", value: service.summary }]),
    ],
  }));
  const notes = [
    ...result.diagnostics,
    ...(rows.length === 0 ? ["No plugins contribute global services."] : []),
  ];
  return {
    title: "Global services",
    tone: "info",
    sections: [
      uiSection("Services", [
        uiRows(rows),
        ...(notes.length === 0 ? [] : [uiList(notes, { style: "bullet" })]),
      ]),
    ],
    footer: `Revision ${result.revision}; ${result.services.length} services; ${result.retainedPolicies.length} retained policy records`,
  };
};

export const renderGlobalListResult = (result: GlobalListResult, ctx?: RenderContext): string =>
  renderUiResult(buildGlobalListSummary(result), ctx, () => {
    const rows = result.services.map((service) => {
      const commands = service.commands.length === 0 ? "-" : service.commands.join(",");
      return `${service.id}\t${service.state}\t${service.plugin}\t${service.source}\t${service.reasons.join(",") || "-"}\t${commands}`;
    });
    return [
      `Policy revision: ${result.revision}`,
      ...result.diagnostics,
      ...(rows.length === 0
        ? ["(no global services)"]
        : ["service\tstate\tplugin\tpolicy\treason\tcommands", ...rows]),
      ...result.retainedPolicies.map(
        (policy) =>
          `Retained policy: ${policy.plugin}; ${policy.enabled === undefined ? "individual preferences" : policy.enabled ? "enabled" : "disabled"}; contributions: ${policy.contributions.map((entry) => `${entry.id}=${(entry.enabled ?? policy.enabled ?? entry.defaultEnabled) ? "enabled" : "disabled"}`).join(", ") || "none"}`,
      ),
    ].join("\n");
  });
