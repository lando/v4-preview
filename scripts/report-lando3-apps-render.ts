import type { Report } from "./report-lando3-apps-data.ts";

type Counts = Report["fileCombinations"];

const inline = (counts: Counts) =>
  Object.entries(counts)
    .map(([key, n]) => `${key}: ${n}`)
    .join(", ") || "none";

const top = (counts: Counts) => {
  const rows = Object.entries(counts);
  return [
    ...rows.slice(0, 5).map(([key, n]) => `  ${n}  ${key}`),
    ...(rows.length > 5 ? [`  … ${rows.length - 5} more groups in JSON`] : []),
  ];
};

export function renderReport(report: Report, format: "json" | "text"): string {
  if (format === "json") return `${JSON.stringify(report, null, 2)}\n`;
  return [
    `Lando 3 apps found: ${report.appsFound}`,
    `Outcomes: ${inline(report.outcomes)}`,
    ...Object.entries(report.reasons).flatMap(([outcome, counts]) =>
      Object.keys(counts).length === 0 ? [] : [`${outcome} reasons:`, ...top(counts)],
    ),
    "Landofile sets:",
    ...top(report.fileCombinations),
    "Recipe declarations (by file set):",
    ...top(report.recipeFiles),
    `Diagnostics: ${inline(report.diagnostics.byKind)}`,
    "Most frequent diagnostic groups:",
    ...top(report.diagnostics.byMessage),
    "Residual keys:",
    ...(Object.keys(report.diagnostics.residualKeys).length
      ? top(report.diagnostics.residualKeys)
      : ["  none"]),
    `Scan skips: ${inline(report.skipped)}`,
    ...(report.lint === undefined
      ? []
      : [
          `Planning lint: ${inline(report.lint.outcomes)}`,
          ...top(report.lint.findings),
          `Lint skips: ${inline(report.lint.skipped)}`,
        ]),
    ...(report.apps ?? []).map(
      ({ path, outcome, reasons }) =>
        `${outcome}: ${JSON.stringify(path)}${reasons.length === 0 ? "" : ` (${reasons.join("; ")})`}`,
    ),
    "",
  ].join("\n");
}
