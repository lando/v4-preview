import { escapeDiagnosticText } from "@lando/sdk/renderer";
import type { FileSyncInfo, FileSyncPolicyInfo, FileSyncPolicyReason } from "@lando/sdk/schema";
import { type UiField, type UiRow, type UiSection, uiList, uiRows, uiSection } from "@lando/sdk/ui";

const reasons = {
  "explicit-engine": "Selected in global config",
  "default-engine": "Selected automatically for this host",
  "sole-engine": "Only compatible installed engine",
  "native-provider": "Provider has native bind mounts",
  "global-passthrough": "Direct mounts selected in global config",
  "no-compatible-engine": "No compatible accelerator for this host and provider",
  "scratch-app": "Lando mounts project files directly in scratch apps",
  "absent-app-mount": "No service mounts the project",
  "service-opt-out": "Acceleration disabled for the service",
  "generated-job": "Lando binds this generated job's project directly",
  unknown: "Reason not recorded",
} satisfies Readonly<Record<FileSyncPolicyReason, string>>;

const shortList = (values: readonly string[]): string => {
  const shown = values.slice(0, 3).map(escapeDiagnosticText).join(", ");
  return values.length > 3 ? `${shown} (+${values.length - 3} more)` : shown || "none";
};

const modeLabel = (mode: FileSyncPolicyInfo["services"][number]["mode"], engineId?: string): string => {
  switch (mode) {
    case "ordinary":
      return "Direct mounts";
    case "accelerated":
      return engineId === undefined ? "Accelerated" : `Accelerated (${escapeDiagnosticText(engineId)})`;
    case "absent":
      return "No project mounts";
    case "unknown":
      return "Unknown";
    default:
      return mode satisfies never;
  }
};

const policyRow = (policy: FileSyncPolicyInfo, label: string): UiRow => {
  const fields: UiField[] = [];
  for (const service of policy.services) {
    if (service.mode === "absent") continue;
    const name = escapeDiagnosticText(service.service);
    if (service.mode !== policy.mode || service.reason !== policy.reason) {
      fields.push({
        label: `${name} files`,
        value: `${modeLabel(service.mode)}; ${reasons[service.reason]}`,
      });
    }
    switch (service.exclusions.kind) {
      case "transport-patterns":
        fields.push({
          label: `${name} exclusions`,
          value: `Transport filters: ${shortList(service.exclusions.patterns)}`,
        });
        break;
      case "directory-overlays":
        fields.push({ label: `${name} exclusions`, value: "Directory overlays; files are not filtered" });
        break;
      case "unknown":
        fields.push({ label: `${name} exclusions`, value: "Not verified" });
        break;
      case "none":
        break;
      default:
        service.exclusions.kind satisfies never;
    }
    if (service.hostBackedIncludes.length > 0) {
      fields.push({
        label: `${name} includes`,
        value: shortList(service.hostBackedIncludes.map(({ target }) => target)),
      });
    }
  }
  const value = modeLabel(policy.reason === "absent-app-mount" ? "absent" : policy.mode, policy.engineId);
  return { label, value, detail: reasons[policy.reason], fields, fieldLayout: "aligned" };
};

const fileSyncRowsAndNotes = (info: FileSyncInfo | undefined) => {
  if (info === undefined || (info.applied === undefined && info.planned === undefined)) return undefined;
  const rows: UiRow[] = [];
  if (info.applied !== undefined) rows.push(policyRow(info.applied, "applied"));
  if (
    info.planned !== undefined &&
    (info.applied === undefined || info.pendingChange || info.applied.mode === "unknown")
  ) {
    rows.push(policyRow(info.planned, info.pendingChange ? "next start" : "planned"));
  }
  const notes = info.pendingChange
    ? ["Run `lando start` to apply the planned change safely."]
    : info.applied !== undefined && info.planned === undefined
      ? ["Desired policy unavailable. Run `lando app:cache:refresh` to inspect desired configuration."]
      : [];
  return { rows, notes };
};

export const fileSyncSection = (info: FileSyncInfo | undefined): UiSection | undefined => {
  const data = fileSyncRowsAndNotes(info);
  if (data === undefined) return undefined;
  return uiSection("Project files", [
    uiRows(data.rows),
    ...(data.notes.length === 0 ? [] : [uiList(data.notes, { style: "bullet" })]),
  ]);
};

export const plainFileSyncLines = (info: FileSyncInfo | undefined): readonly string[] => {
  const data = fileSyncRowsAndNotes(info);
  if (data === undefined) return [];
  return [
    ...data.rows.flatMap((row) => [
      `project-files\t${row.label}\t${row.value}\t${row.detail}`,
      ...(row.fields ?? []).map(({ label, value }) => `project-files\t${row.label}\t${label}\t${value}`),
    ]),
    ...data.notes.map((note) => `project-files\tnote\t${note}`),
  ];
};
