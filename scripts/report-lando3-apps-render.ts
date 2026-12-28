import type { Report } from "./report-lando3-apps-data.ts";

const inline = (counts: Report["fileCombinations"]) =>
  Object.entries(counts)
    .map(([key, n]) => `${key}: ${n}`)
    .join(", ") || "none";

type PublicSample = {
  readonly pinned: number;
  readonly unavailable: number;
  readonly unavailableApps?: readonly string[];
};

export function renderReport(
  report: Report & { readonly publicSample?: PublicSample },
  format: "json" | "text",
): string {
  if (format === "json") return `${JSON.stringify(report, null, 2)}\n`;
  const sections = {
    ...report.reasons,
    "Landofile sets": report.fileCombinations,
    "Recipe declarations by file": report.recipeFiles,
    "Diagnostic groups": report.diagnostics.byGroup,
    "Residual keys": report.diagnostics.residualKeys,
    "Missing versions": report.diagnostics.missingVersions,
    "Invalid lint findings": report.lint?.invalidFindings ?? {},
  };
  const sample = report.publicSample;
  return [
    ...(sample ? [`Pinned public apps: ${sample.pinned} (${sample.unavailable} unavailable)`] : []),
    `Distinct Lando 3 apps: ${report.appsFound} (${report.copiesFolded} copies folded)`,
    `Unreadable Landofile sets: ${report.unreadable}`,
    `Unparseable Landofile sets: ${report.unparseable}`,
    `Crashed before detection: ${report.undetected}`,
    `Outcomes: ${inline(report.outcomes)}`,
    `Diagnostics: ${inline(report.diagnostics.byKind)}`,
    ...(report.lint ? [`Planning lint: ${inline(report.lint.outcomes)}`] : []),
    ...Object.entries(sections).map(
      ([label, counts]) => `${label}: ${inline(Object.fromEntries(Object.entries(counts).slice(0, 5)))}`,
    ),
    `Scan skips: ${inline(report.skipped)}`,
    ...(sample?.unavailableApps ?? []).map((url) => `Unavailable: ${url}`),
    ...(report.apps ?? []).map((app) => JSON.stringify(app)),
    ...Object.entries(report.messages ?? {}).map(
      ([group, messages]) => `${group}: ${JSON.stringify(messages)}`,
    ),
    "",
  ].join("\n");
}
