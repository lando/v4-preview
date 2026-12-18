import type { GlobalPolicyChangeResult } from "@lando/engine/operations/global-policy";
import {
  type UiKvItem,
  type UiRow,
  type UiSection,
  uiCallout,
  uiDocument,
  uiKv,
  uiList,
  uiRows,
  uiSection,
} from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../../renderer-boundary";

export const renderGlobalPolicyChangeResult = (
  result: GlobalPolicyChangeResult,
  ctx?: RenderContext,
): string => {
  const blockedOrUnverified = result.states.filter(
    (state) => state.state === "blocked" || state.state === "unverified",
  );
  const hasErrors =
    result.impact.validationErrors.length > 0 ||
    blockedOrUnverified.some((state) => state.state === "blocked") ||
    result.impact.dependencyBlockers.length > 0;
  const hasWarnings =
    blockedOrUnverified.length > 0 ||
    result.impact.uncertainties.length > 0 ||
    result.impact.consumers.length > 0;
  const kv: UiKvItem[] = [
    {
      label: "Policy",
      value: `${result.impact.desired}; ${result.impact.policyChanges ? "preferences change" : "preferences unchanged"}`,
    },
    {
      label: "Contributions",
      value: result.contributions.length === 0 ? "none" : result.contributions.join(", "),
      ...(result.contributions.length === 0 ? { muted: true } : {}),
    },
    ...(result.plugins.length === 0 ? [] : [{ label: "Plugin policy", value: result.plugins.join(", ") }]),
    {
      label: "Containers removed",
      value: result.servicesRemoved.length === 0 ? "none" : result.servicesRemoved.join(", "),
      ...(result.servicesRemoved.length === 0 ? { muted: true } : {}),
    },
    ...(result.dist === undefined
      ? []
      : [{ label: "Generated config", value: `${result.dist.path} (${result.dist.status})` }]),
  ];
  const sections: UiSection[] = [];
  if (blockedOrUnverified.length > 0) {
    sections.push(
      uiSection(
        "States",
        [
          uiRows(
            blockedOrUnverified.map(
              (state): UiRow => ({
                label: state.id,
                tone: state.state === "blocked" ? "error" : "warn",
                value: state.state,
                ...(state.reasons.length === 0 ? {} : { detail: state.reasons.join(", ") }),
              }),
            ),
          ),
        ],
        { tone: hasErrors ? "error" : "warn" },
      ),
    );
  }
  if (result.impact.dependencyBlockers.length > 0) {
    sections.push(uiSection("Required by", [uiList(result.impact.dependencyBlockers)], { tone: "error" }));
  }
  if (result.impact.consumers.length > 0) {
    sections.push(
      uiSection(
        "Affected apps",
        [
          uiRows(
            result.impact.consumers.map((consumer) => ({
              label: `${consumer.name} (${consumer.kind})`,
              tone: "warn" as const,
              value: consumer.globalServices.join(", "),
              detail: `${consumer.id} · ${consumer.root} · ${consumer.provider}${
                consumer.routes.length === 0 ? "" : ` · routes ${consumer.routes.join(", ")}`
              }`,
            })),
          ),
        ],
        { tone: "warn" },
      ),
    );
  }
  if (result.impact.validationErrors.length > 0) {
    sections.push(
      uiSection(
        "Validation",
        [uiList(result.impact.validationErrors.map((text) => ({ text, tone: "error" as const })))],
        { tone: "error" },
      ),
    );
  }
  if (result.impact.routes.length > 0) {
    sections.push(
      uiSection("Routes", [
        uiRows(
          result.impact.routes.map((route) => ({
            label: route.hostname,
            tone: "info" as const,
            value: route.service,
          })),
        ),
      ]),
    );
  }
  if (result.impact.uncertainties.length > 0) {
    sections.push(
      uiSection(
        "Unverified",
        [uiList(result.impact.uncertainties.map((text) => ({ text, tone: "warn" as const })))],
        { tone: "warn" },
      ),
    );
  }
  const notes = [
    ...(result.impact.allowDisruption
      ? [{ text: "Consumer disruption acknowledged; apps are left running.", tone: "warn" as const }]
      : []),
    { text: "Named volumes preserved.", muted: true },
  ];
  return renderUiResult(
    uiDocument({
      title: result.dryRun ? `Global ${result.operation} preview` : `Global ${result.operation} completed`,
      tone: hasErrors ? "error" : hasWarnings ? "warn" : "ok",
      subtitle: `revision ${result.revision}`,
      blocks: [
        ...(result.dryRun
          ? [uiCallout("Dry run — no changes were saved.", { tone: "warn", title: "Preview" })]
          : []),
        uiKv(kv),
        uiList(notes),
      ],
      ...(sections.length === 0 ? {} : { sections }),
      ...(result.operation === "enable" ? { nextSteps: ["lando global:start"] } : {}),
      footer: result.dryRun ? "dry-run · no changes saved" : `revision ${result.revision}`,
    }),
    ctx,
    () =>
      [
        result.dryRun
          ? `Global ${result.operation} preview (revision ${result.revision}); no changes saved.`
          : `Global ${result.operation} completed (revision ${result.revision}).`,
        `Policy: ${result.impact.desired}; ${result.impact.policyChanges ? "preferences change" : "preferences unchanged"}`,
        `Contributions: ${result.contributions.length === 0 ? "none" : result.contributions.join(", ")}`,
        ...(result.plugins.length === 0
          ? []
          : [`Plugin policy applies to current and future contributions: ${result.plugins.join(", ")}`]),
        ...blockedOrUnverified.map((state) => `${state.id}: ${state.state}; ${state.reasons.join(", ")}`),
        ...(result.impact.dependencyBlockers.length === 0
          ? []
          : [`Required by: ${result.impact.dependencyBlockers.join(", ")}`]),
        ...result.impact.consumers.map(
          (consumer) =>
            `Affected ${consumer.kind} app: ${consumer.name} (${consumer.id}, ${consumer.root}, ${consumer.provider}); requires ${consumer.globalServices.join(", ")}${consumer.routes.length === 0 ? "" : `; routes ${consumer.routes.join(", ")}`}`,
        ),
        ...(result.impact.allowDisruption
          ? ["Consumer disruption explicitly acknowledged for this invocation; apps are left running."]
          : []),
        ...result.impact.validationErrors.map((error) => `Validation: ${error}`),
        ...result.impact.routes.map((route) => `Route: ${route.hostname} (${route.service})`),
        ...result.impact.uncertainties.map((uncertainty) => `Unverified: ${uncertainty}`),
        `Containers removed: ${result.servicesRemoved.length === 0 ? "none" : result.servicesRemoved.join(", ")}`,
        ...(result.dist === undefined
          ? []
          : [`Generated configuration: ${result.dist.path} (${result.dist.status})`]),
        "Named volumes preserved.",
        ...(result.operation === "enable"
          ? ["Run `lando global:start` when you want to start enabled services."]
          : []),
      ].join("\n"),
  );
};
