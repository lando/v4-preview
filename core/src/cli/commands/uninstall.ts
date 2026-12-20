import {
  describeEngineClaim,
  forgetCommand,
  groupClaimsByEngine,
} from "@lando/container-runtime/purge-placement";
import type { UninstallResult, UninstallStepStatus } from "@lando/engine/operations/uninstall";
import { type UiDocument, type UiTone, uiCallout, uiRows, uiSection } from "@lando/sdk/ui";
import { type RenderContext, renderUiResult } from "../renderer-boundary";

const statusLabel = (status: UninstallStepStatus): string => {
  switch (status) {
    case "owned":
      return "owned by Lando";
    case "user-owned":
      return "user-owned";
    case "manual":
      return "manual remediation";
    case "skipped":
      return "skipped";
  }
};

const uninstallStepTone = (step: UninstallResult["steps"][number]): UiTone => {
  if (step.outcome === "failed") return "error";
  if (step.outcome === "completed") return "ok";
  if (step.status === "skipped") return "skipped";
  if (step.status === "manual" || step.status === "user-owned") return "warn";
  return "warn";
};

const uninstallSubtitle = (result: UninstallResult): string => {
  if (result.refused) return `refused · ${result.mode}`;
  if (result.dryRun) return `dry-run · ${result.mode}`;
  if (result.failed) return `incomplete · ${result.mode}`;
  return `complete · ${result.mode}`;
};

type UnattributableRecord = NonNullable<UninstallResult["unattributableRecords"]>[number];

/** A record that names no engine: no waiver reaches it, so name the commands that do. */
const describeUnattributableRecord = (record: UnattributableRecord): string => {
  const roots = record.appRoots.join(", ");
  const resource = record.resources === 1 ? "resource" : "resources";
  return `${record.providerId}: a recorded ${record.kind.replace("-", " ")} for ${roots} (${record.resources} ${resource}) names no engine, so purge cannot verify it and \`--forget-engine\` cannot waive it`;
};

const unattributableNextStep = (result: UninstallResult): string | undefined => {
  const records = result.unattributableRecords ?? [];
  if (records.length === 0) return undefined;
  const commands = [
    ...new Set(
      records.flatMap((record) =>
        record.appRoots.map(
          (root) =>
            `from ${root} run \`lando destroy --provider=${record.providerId} --keep-data --yes\`, or \`lando destroy --root ${root} --provider=${record.providerId} --keep-data --yes\` if that folder is gone`,
        ),
      ),
    ),
  ];
  return `To drop ${records.length === 1 ? "that record" : "those records"}, ${commands.join("; ")}; then rerun the purge.`;
};

const forgetNextStep = (result: UninstallResult): string | undefined => {
  const groups = groupClaimsByEngine(result.unverifiedEngines ?? []);
  if (groups.length === 0) return undefined;
  const endpoints = [...new Set(groups.map((group) => group.endpoint))].join(", ");
  const command = forgetCommand(groups.map((group) => group.id));
  return `Reconnect to ${endpoints} and retry, or forget those records with \`${command}\`; Lando then removes nothing from that engine.`;
};

const executeCommand = (result: UninstallResult): string => {
  if (result.mode !== "purge") return "lando uninstall --keep-data --yes";
  const ids = (result.unverifiedEngines ?? []).map((claim) => claim.id);
  return ids.length === 0 ? "lando uninstall --purge --yes" : forgetCommand(ids);
};

const uninstallNextSteps = (result: UninstallResult): ReadonlyArray<string> => {
  if (result.refused) {
    const forget = forgetNextStep(result);
    return [
      `Rerun \`${executeCommand(result)}\` after reviewing this plan.`,
      ...(forget === undefined ? [] : [forget]),
    ];
  }
  if (result.dryRun || result.failed) {
    const forget = forgetNextStep(result);
    const unattributable = unattributableNextStep(result);
    const steps = [
      ...(forget === undefined ? [] : [forget]),
      ...(unattributable === undefined ? [] : [unattributable]),
    ];
    return result.dryRun
      ? ["No changes were made.", ...steps]
      : [
          ...steps,
          `Partial failure report: ${result.reportPath ?? "unavailable"}. Rerun the same uninstall command after remediation.`,
        ];
  }
  return ["removed allowed Lando-owned uninstall targets."];
};

export const buildUninstallSummary = (result: UninstallResult): UiDocument => ({
  title: "Uninstall plan",
  tone: result.refused || result.failed ? "error" : result.dryRun ? "warn" : "ok",
  subtitle: uninstallSubtitle(result),
  ...(result.refused
    ? {
        blocks: [
          uiCallout("Destructive execution requires `--yes`. No targets were removed.", {
            tone: "error",
            title: "Refused",
          }),
        ],
      }
    : result.dryRun
      ? {
          blocks: [uiCallout("Dry run — no targets were removed.", { tone: "warn", title: "Preview" })],
        }
      : {}),
  sections: [
    uiSection("targets", [
      uiRows(
        result.steps.map((step) => {
          const outcome = step.outcome === undefined ? "" : ` [${step.outcome}]`;
          const detail =
            step.error === undefined
              ? step.detail
              : `${step.detail} Error: ${step.error.replace(/\.$/u, "")}.`;
          return {
            label: step.label,
            tone: uninstallStepTone(step),
            value: `${statusLabel(step.status)}${outcome}`,
            detail,
            fieldLayout: "aligned",
            fields: [{ label: "target", value: step.target }],
          };
        }),
      ),
    ]),
    ...(result.unverifiedEngines === undefined || result.unverifiedEngines.length === 0
      ? []
      : [
          uiSection("unverified engines", [
            uiRows(
              groupClaimsByEngine(result.unverifiedEngines).map((group) => ({
                label: group.id,
                tone: "warn",
                value: group.endpoint,
                detail: `${describeEngineClaim(group)}. Lando leaves those records untouched.`,
              })),
            ),
          ]),
        ]),
    ...(result.unattributableRecords === undefined || result.unattributableRecords.length === 0
      ? []
      : [
          uiSection("records with no engine", [
            uiRows(
              result.unattributableRecords.map((record) => ({
                label: record.providerId,
                tone: "warn",
                value: record.kind,
                detail: describeUnattributableRecord(record),
              })),
            ),
          ]),
        ]),
  ],
  nextSteps: [...uninstallNextSteps(result)],
  footer: `${result.steps.length} targets · mode ${result.mode}`,
});

export const formatUninstallResult = (result: UninstallResult): string => {
  const heading = result.refused
    ? "uninstall refused: destructive execution requires --yes\nuninstall plan"
    : result.dryRun
      ? `uninstall plan (dry-run)\nmode: ${result.mode}`
      : result.failed
        ? `uninstall incomplete\nmode: ${result.mode}`
        : `uninstall complete\nmode: ${result.mode}`;
  const lines = result.steps.map((step) => {
    const action = step.destructive ? "destructive" : "non-destructive";
    const outcome = step.outcome === undefined ? "" : ` [${step.outcome}]`;
    const error = step.error === undefined ? "" : ` Error: ${step.error.replace(/\.$/u, "")}.`;
    return `- ${step.label}: ${statusLabel(step.status)}${outcome} (${action}) — ${step.target}. ${step.detail}${error}`;
  });
  const engines = groupClaimsByEngine(result.unverifiedEngines ?? []).map(
    (group) => `- ${describeEngineClaim(group)}. Lando leaves those records untouched.`,
  );
  const unattributable = (result.unattributableRecords ?? []).map(
    (record) => `- ${describeUnattributableRecord(record)}.`,
  );
  return [heading, ...lines, ...engines, ...unattributable, ...uninstallNextSteps(result)].join("\n");
};

export const renderUninstallResult = (
  result: UninstallResult,
  ctx?: RenderContext,
  setExitCode: (code: number) => void = (code) => {
    process.exitCode = code;
  },
): string => {
  if (result.refused || result.failed) setExitCode(1);
  return renderUiResult(buildUninstallSummary(result), ctx, () => formatUninstallResult(result));
};
