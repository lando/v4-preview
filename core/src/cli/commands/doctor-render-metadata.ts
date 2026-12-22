import { type UiSection, uiRows, uiSection } from "@lando/sdk/ui";
import type { DoctorCheck, DoctorProvider, DoctorReport, DoctorSelection } from "./doctor-contract";

const selectionLabels = {
  flag: "--provider",
  landofile: "Landofile",
  env: "LANDO_PROVIDER",
  config: "defaultProviderId",
  default: "default",
} as const satisfies Record<DoctorSelection["source"], string>;

const providerSummary = (
  { id, version, kind, selection, runtimeStatus, runtime }: DoctorProvider,
  selected: DoctorCheck | undefined,
  all: boolean,
) => {
  const source = selection.source === "default" ? "default" : `set by ${selectionLabels[selection.source]}`;
  const header = [`provider ${id}${version === undefined ? "" : ` ${version}`} (${kind}, ${source})`];
  // A failed probe puts its error message in both runtimeStatus and the visible finding.
  const probeFailed =
    runtimeStatus !== undefined && selected?.status === "fail" && selected.context.message === runtimeStatus;
  const status = [runtime?.version, probeFailed ? "unknown" : runtimeStatus].filter(Boolean).join(" ");
  if (status) header.push(`runtime ${status}`);
  for (const key of ["flag", "landofile", "env", "config", "capabilityDefault"] as const) {
    const value = selection.inputs[key];
    // The built-in default is not a choice anyone made, so it does not count as a disagreement.
    if (value === undefined || (!all && (value === id || key === "capabilityDefault"))) continue;
    const label = selectionLabels[key === "capabilityDefault" ? "default" : key];
    header.push(`${label}: ${value}`);
  }
  return header;
};

const plainProviderHeader = (provider: DoctorProvider) => {
  const selection = provider.selection;
  return [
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
};

export const providerHeader = (
  report: DoctorReport,
  mode: "plain" | "summary" | "all",
): ReadonlyArray<string> => {
  const { provider } = report;
  if (provider === undefined) return [];
  const selected = report.checks.find((check) => check.id === "provider/selected-provider");
  const header =
    mode === "plain" ? plainProviderHeader(provider) : providerSummary(provider, selected, mode === "all");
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

export const capabilitiesSection = (provider: DoctorProvider | undefined): UiSection | undefined => {
  const capabilities = provider?.capabilities;
  if (capabilities === undefined || Object.keys(capabilities).length === 0) return undefined;
  return uiSection("Capabilities", [
    uiRows(
      Object.entries(capabilities).map(([label, value]) => ({
        label,
        value: typeof value === "object" && value !== null ? JSON.stringify(value) : String(value),
      })),
    ),
  ]);
};

export const skippedSection = (report: DoctorReport): UiSection | undefined =>
  report.skipped.length === 0
    ? undefined
    : uiSection("Skipped", [
        uiRows(
          report.skipped.map((entry) => ({
            label: entry.check ?? entry.section,
            tone: "skipped",
            fields: [
              ...(entry.check === undefined ? [] : [{ label: "section", value: entry.section }]),
              { label: "reason", value: entry.reason },
            ],
          })),
        ),
      ]);
