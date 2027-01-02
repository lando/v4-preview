// allow: SIZE_OK — one uninstall summary keeps plan steps, engine rows, claims, and remediation ordered on one surface.
import {
  describeEngineClaim,
  forgetCommand,
  groupClaimsByEngine,
} from "@lando/container-runtime/purge-placement";
import { type UninstallResult, type UninstallStepStatus, plural } from "@lando/engine/operations/uninstall";
import { shellArg } from "@lando/paths/shell-quote";
import { type UiDocument, type UiRow, type UiTone, uiCallout, uiRows, uiSection } from "@lando/sdk/ui";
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
type PurgeEngine = NonNullable<UninstallResult["engines"]>[number];

const ENGINE_LIST_LIMIT = 5;

const engineList = (entries: readonly string[]): string =>
  entries.length <= ENGINE_LIST_LIMIT
    ? entries.join("; ")
    : `${entries.slice(0, ENGINE_LIST_LIMIT).join("; ")}; and ${entries.length - ENGINE_LIST_LIMIT} more`;

const capitalize = (text: string): string => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

const describeEngineInspection = (engine: PurgeEngine): string => {
  switch (engine.scope) {
    case "data-root":
      switch (engine.inspection.status) {
        case "reachable": {
          const { container, network, volume, image } = engine.inspection.counts;
          return `reachable: ${plural(container, "container")}, ${plural(network, "network")}, ${plural(volume, "volume")}, ${plural(image, "image")}`;
        }
        case "skipped":
          return `skipped: ${engine.inspection.reason.replace(/\.$/u, "")}`;
        default: {
          const exhaustive: never = engine.inspection;
          return exhaustive;
        }
      }
    case "private-storage": {
      const place = engine.placement === "linux-runtime" ? "private Linux runtime" : "created machine";
      switch (engine.inspection.status) {
        case "inspected": {
          const { container, pod, volume, network, image } = engine.inspection.counts;
          return `${place}: ${plural(container, "container")}, ${plural(pod, "pod")}, ${plural(volume, "volume")}, ${plural(network, "network")}, ${plural(image, "image")}`;
        }
        case "uninspected":
          return `${place}: could not be counted (${engine.inspection.reason.replace(/\.$/u, "")})`;
        default: {
          const exhaustive: never = engine.inspection;
          return exhaustive;
        }
      }
    }
    default: {
      const exhaustive: never = engine;
      return exhaustive;
    }
  }
};

const describeEngineResult = (engine: PurgeEngine): string | undefined => {
  const result = engine.result;
  if (result === undefined) return undefined;
  switch (result.action) {
    case "failed":
      return `${result.attempted.replace("-", " ")} failed: ${result.error.replace(/\.$/u, "")}`;
    case "none":
      return "already absent; nothing was removed";
    case "swept":
    case "reset":
    case "removed-with-machine": {
      const parts = [
        ...(result.removed.length === 0 ? [] : [`removed ${engineList(result.removed)}`]),
        ...(result.retained.length === 0 ? [] : [`kept ${engineList(result.retained)}`]),
        ...(result.failed.length === 0 ? [] : [`failed ${engineList(result.failed)}`]),
        ...(engine.scope === "data-root" && engine.outsideScope !== undefined && engine.outsideScope > 0
          ? [`${plural(engine.outsideScope, "resource")} outside scope`]
          : []),
      ];
      const detail = parts.join("; ");
      if (result.action === "removed-with-machine") return `removed with machine: ${detail}`;
      return parts.length === 0 ? `${result.action}; nothing was removed` : `${result.action}: ${detail}`;
    }
    default: {
      const exhaustive: never = result;
      return exhaustive;
    }
  }
};

const describePurgeEngine = (engine: PurgeEngine): string => {
  const inspection = `${capitalize(describeEngineInspection(engine))}.`;
  const result = describeEngineResult(engine);
  return result === undefined ? inspection : `${inspection} ${capitalize(result)}.`;
};

const purgeEngineLabel = (engine: PurgeEngine): string => {
  switch (engine.scope) {
    case "data-root":
      return `${engine.provider} (data-root)`;
    case "private-storage":
      return engine.placement === "linux-runtime"
        ? "lando (private Linux runtime)"
        : "lando (created machine)";
    default: {
      const exhaustive: never = engine;
      return exhaustive;
    }
  }
};

const purgeEngineTone = (engine: PurgeEngine): UiTone => {
  const result = engine.result;
  if (result?.action === "failed" || result?.failed.length) return "error";
  if (engine.inspection.status === "skipped" || engine.inspection.status === "uninspected") return "warn";
  if (result?.retained.length) return "warn";
  return "ok";
};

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

const forgetNextStep = (result: UninstallResult, undoFlags: string): string | undefined => {
  const groups = groupClaimsByEngine(result.unverifiedEngines ?? []);
  if (groups.length === 0) return undefined;
  const endpoints = [...new Set(groups.map((group) => group.endpoint))].join(", ");
  const command = forgetCommand(groups.map((group) => group.id));
  return `Reconnect to ${endpoints} and retry, or forget those records with \`${command}${undoFlags}\`; Lando then removes nothing from that engine.`;
};

const executeCommand = (result: UninstallResult, undoFlags: string): string => {
  if (result.mode !== "purge") return "lando uninstall --keep-data --yes";
  const ids = (result.unverifiedEngines ?? []).map((claim) => claim.id);
  return `${ids.length === 0 ? "lando uninstall --purge --yes" : forgetCommand(ids)}${undoFlags}`;
};

const uninstallNextSteps = (result: UninstallResult, undo: readonly string[]): ReadonlyArray<string> => {
  const undoFlags = undo.map((id) => ` --undo ${shellArg(id)}`).join("");
  if (result.refused) {
    const forget = forgetNextStep(result, undoFlags);
    return [
      `Rerun \`${executeCommand(result, undoFlags)}\` after reviewing this plan.`,
      ...(forget === undefined ? [] : [forget]),
    ];
  }
  if (result.dryRun || result.failed) {
    const forget = forgetNextStep(result, undoFlags);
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

export const buildUninstallSummary = (result: UninstallResult, undo: readonly string[] = []): UiDocument => {
  const engines = result.engines ?? [];
  return {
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
      uiSection("Targets", [
        uiRows(
          result.steps.map((step): UiRow => {
            const outcome = step.outcome === undefined ? "" : ` [${step.outcome}]`;
            const error = step.error === undefined ? "" : `Error: ${step.error.replace(/\.$/u, "")}.`;
            const detail = [step.detail, error].filter((part) => part.length > 0).join(" ");
            return {
              label: step.label,
              tone: uninstallStepTone(step),
              value: `${statusLabel(step.status)}${outcome}`,
              ...(detail === "" ? {} : { detail }),
              fieldLayout: "aligned",
              fields: [{ label: "target", value: step.target }],
            };
          }),
        ),
      ]),
      ...(engines.length === 0
        ? []
        : [
            uiSection("Engines", [
              uiRows(
                engines.map((engine) => ({
                  label: purgeEngineLabel(engine),
                  tone: purgeEngineTone(engine),
                  value: engine.endpoint,
                  detail: describePurgeEngine(engine),
                })),
              ),
            ]),
          ]),
      ...(result.unverifiedEngines === undefined || result.unverifiedEngines.length === 0
        ? []
        : [
            uiSection("Unverified engines", [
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
            uiSection("Records with no engine", [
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
    nextSteps: [...uninstallNextSteps(result, undo)],
    ...(result.steps.length === 0 ? {} : { footer: plural(result.steps.length, "target") }),
  };
};

export const formatUninstallResult = (result: UninstallResult, undo: readonly string[] = []): string => {
  const engines = result.engines ?? [];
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
    const detail = step.detail;
    return `- ${step.label}: ${statusLabel(step.status)}${outcome} (${action}) — ${step.target}.${detail === "" ? "" : ` ${detail}`}${error}`;
  });
  const engineLines = engines.map(
    (engine) => `- ${purgeEngineLabel(engine)} at ${engine.endpoint}: ${describePurgeEngine(engine)}`,
  );
  const unverified = groupClaimsByEngine(result.unverifiedEngines ?? []).map(
    (group) => `- ${describeEngineClaim(group)}. Lando leaves those records untouched.`,
  );
  const unattributable = (result.unattributableRecords ?? []).map(
    (record) => `- ${describeUnattributableRecord(record)}.`,
  );
  return [
    heading,
    ...lines,
    ...engineLines,
    ...unverified,
    ...unattributable,
    ...uninstallNextSteps(result, undo),
  ].join("\n");
};

export const renderUninstallResult = (
  result: UninstallResult,
  ctx?: RenderContext,
  setExitCode: (code: number) => void = (code) => {
    process.exitCode = code;
  },
  undo?: readonly string[],
): string => {
  if (result.refused || result.failed) setExitCode(1);
  return renderUiResult(buildUninstallSummary(result, undo), ctx, () => formatUninstallResult(result, undo));
};
