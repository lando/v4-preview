import type { SummarySection } from "@lando/renderer/summary";
import type { DoctorProvider, DoctorReport } from "./doctor-contract";

export const providerHeader = (report: DoctorReport): ReadonlyArray<string> => {
  const { provider } = report;
  if (provider === undefined) return [];
  const selection = provider.selection;
  const header = [
    `provider: ${provider.id}`,
    ...(provider.name === undefined ? [] : [`providerName: ${provider.name}`]),
    ...(provider.version === undefined ? [] : [`providerVersion: ${provider.version}`]),
    `providerKind: ${provider.kind}`,
    ...(provider.runtimeStatus === undefined ? [] : [`runtimeStatus: ${provider.runtimeStatus}`]),
    ...(provider.runtime?.version === undefined ? [] : [`runtimeVersion: ${provider.runtime.version}`]),
    `selectionSource: ${selection.source}`,
    ...Object.entries(selection.inputs).map(
      ([key, value]) =>
        `selectionInput${key === "capabilityDefault" ? "Default" : key[0]?.toUpperCase() + key.slice(1)}: ${value}`,
    ),
  ];
  const selected = report.checks.find((check) => check.id === "provider/selected-provider");
  const registration = selected?.context.amd64Registration;
  if (
    provider.capabilities?.architectureEmulation === false &&
    (registration === "provider-selection" || registration === "status-check")
  ) {
    const when = registration === "provider-selection" ? "at provider selection" : "during this status check";
    header.push(
      `emulation: Podman reported a registered linux/amd64 emulator ${when}. Lando cannot plan services that require emulation.`,
    );
  }
  return header;
};

export const capabilitiesSection = (provider: DoctorProvider | undefined): SummarySection | undefined => {
  const capabilities = provider?.capabilities;
  if (capabilities === undefined || Object.keys(capabilities).length === 0) return undefined;
  return {
    title: "capabilities",
    rows: Object.entries(capabilities).map(([label, value]) => ({
      label,
      value: typeof value === "object" && value !== null ? JSON.stringify(value) : String(value),
    })),
  };
};

export const skippedSection = (report: DoctorReport): SummarySection | undefined =>
  report.skipped.length === 0
    ? undefined
    : {
        title: "skipped",
        rows: report.skipped.map((entry) => ({
          label: entry.check ?? entry.section,
          value: "SKIPPED",
          tone: "skipped",
          fields: [
            ...(entry.check === undefined ? [] : [{ label: "section", value: entry.section }]),
            { label: "reason", value: entry.reason },
          ],
        })),
      };
