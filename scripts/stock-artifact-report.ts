import {
  type GuideImageReport,
  guideImageFinding,
  guideImageUncheckedReason,
  partitionGuideImages,
} from "./guide-image-report.ts";
import { formatGuideImagesSection } from "./guide-image-section.ts";
import { reportCode } from "./managed-report-issue.ts";
import { DAY_MS, STALE_AFTER_DAYS, type TagLookup } from "./stock-artifact-registry.ts";
import {
  type CatalogEolFinding,
  EOL_APPROACHING_DAYS,
  type UpstreamCycleFinding,
  type UpstreamCycleReport,
} from "./stock-artifact-upstream-cycles.ts";

const ISO_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;
const MAX_WARNING_ITEMS = 12;

const safeTableDate = (value: string): string =>
  ISO_DATE_ONLY.test(value) ? value : reportCode(value, { table: true });

const formatEolSection = (
  eolFindings: readonly CatalogEolFinding[],
  fetchError: string | undefined,
): readonly string[] => {
  const heading =
    fetchError === undefined
      ? `## End-of-life and approaching EOL (${eolFindings.length})`
      : "## End-of-life and approaching EOL";
  const lines: string[] = [heading, ""];
  if (eolFindings.length > 0) {
    lines.push("| Service | Version | Status | EOL date |", "| --- | --- | --- | --- |");
    for (const row of eolFindings) {
      const days = row.daysUntilEol ?? 0;
      const status =
        row.status === "eol"
          ? row.allVersionsEol
            ? "EOL (entire catalog)"
            : "EOL"
          : days === 0
            ? "Approaching EOL (last day)"
            : `Approaching EOL (${days} ${days === 1 ? "day" : "days"})`;
      lines.push(
        `| ${reportCode(row.service, { table: true })} | ${reportCode(row.version, { table: true })} | ${status} | ${safeTableDate(row.eolDate)} |`,
      );
    }
  }
  if (fetchError !== undefined) {
    if (eolFindings.length > 0) lines.push("");
    lines.push(`Not checked: ${reportCode(fetchError)}`);
    return lines;
  }
  if (eolFindings.length === 0) lines.push("None.");
  return lines;
};

const formatNewerUpstreamCycles = (
  findings: readonly UpstreamCycleFinding[],
  fetchError: string | undefined,
): readonly string[] => {
  const heading =
    fetchError === undefined ? `## Newer upstream cycles (${findings.length})` : "## Newer upstream cycles";
  const lines: string[] = [heading, ""];
  if (findings.length > 0) {
    lines.push("| Service | Catalog max | Newer cycle | Release date |", "| --- | --- | --- | --- |");
    for (const row of findings) {
      lines.push(
        `| ${reportCode(row.service, { table: true })} | ${reportCode(row.catalogMax, { table: true })} | ${reportCode(row.cycle, { table: true })} | ${safeTableDate(row.releaseDate)} |`,
      );
    }
  }
  if (fetchError !== undefined) {
    if (findings.length > 0) lines.push("");
    lines.push(`Not checked: ${reportCode(fetchError)}`);
    return lines;
  }
  if (findings.length === 0) lines.push("None.");
  return lines;
};

export const formatCanarySummary = (
  lookups: readonly TagLookup[],
  now: number,
  upstream: Partial<UpstreamCycleReport>,
  guide: GuideImageReport,
): string => {
  const findings = upstream.findings ?? [];
  const eolFindings = upstream.eolFindings ?? [];
  const stale = lookups.filter((lookup) => lookup.verdict === "stale");
  const unknown = lookups.filter((lookup) => lookup.verdict === "unknown");
  const fresh = lookups.filter((lookup) => lookup.verdict === "fresh");
  const eolCount = eolFindings.filter((row) => row.status === "eol").length;
  const approachingCount = eolFindings.filter((row) => row.status === "approaching").length;
  const guideSections = partitionGuideImages(guide);

  const upstreamSummary =
    upstream.fetchError !== undefined
      ? "upstream lifecycle lookup incomplete"
      : `${eolCount} EOL, ${approachingCount} approaching EOL within ${EOL_APPROACHING_DAYS} days, ${findings.length} newer cycles`;
  const productSummary =
    upstream.checkedProducts === undefined ? "" : ` across ${upstream.checkedProducts} upstream products`;
  const guideSummary =
    guide.error !== undefined
      ? "Guide images not checked."
      : `Guide images: ${guideSections.actionable.length} actionable, ${guideSections.unchecked.length} not checked, ${guideSections.current.length} current.`;

  const lines = [
    "# Stock artifact age canary",
    "",
    "Advisory: stock service catalog images, built-in defaults, upstream release lifecycles (including PHP Apache, FPM, and CLI bases), and third-party images pinned in guide fixtures.",
    "Mutable Docker Hub tags use tag update time. Other registries and digest pins use SHA-256-verified image config creation time (Linux amd64 preferred for an index).",
    "Upstream lifecycles compare mapped stock service catalogs and versioned defaults against endoflife.date (skipping node, Tomcat, and Xdebug, which have their own bump workflows).",
    "This does not replace the stock PHP weekly refresh or rebuild `refresh:true`.",
    "",
    `Checked ${lookups.length} image references (${stale.length} stale, ${unknown.length} unknown, ${fresh.length} fresh)${productSummary}; ${upstreamSummary}. Images older than ${STALE_AFTER_DAYS} days are stale.`,
    guideSummary,
    "",
    ...formatEolSection(eolFindings, upstream.fetchError),
    "",
    ...formatNewerUpstreamCycles(findings, upstream.fetchError),
    "",
    ...formatGuideImagesSection(guide),
  ];

  const renderImageTable = (rows: readonly TagLookup[]): readonly string[] => [
    "| Image reference | Observation |",
    "| --- | --- |",
    ...rows.map((row) => {
      const observation =
        row.verdict === "unknown"
          ? reportCode(row.detail, { table: true })
          : `${new Date(row.rebuiltAtMs).toISOString()} (${Math.floor((now - row.rebuiltAtMs) / DAY_MS)} days; ${row.source})`;
      return `| ${reportCode(row.tag, { table: true })} | ${observation} |`;
    }),
  ];

  for (const [heading, rows] of [
    ["Stale", stale],
    ["Unknown", unknown],
  ] as const) {
    lines.push("", `## ${heading} (${rows.length})`, "");
    if (rows.length === 0) {
      lines.push("None.");
      continue;
    }
    lines.push(...renderImageTable(rows));
  }

  lines.push("", `## Fresh (${fresh.length})`, "");
  if (fresh.length === 0) {
    lines.push("None.");
  } else {
    lines.push(
      "<details>",
      `<summary>Show ${fresh.length} fresh image references</summary>`,
      "",
      ...renderImageTable(fresh),
      "",
      "</details>",
    );
  }
  return `${lines.join("\n")}\n`;
};

const summarizeList = (items: readonly string[]): string =>
  items.length <= MAX_WARNING_ITEMS
    ? items.join(", ")
    : `${items.slice(0, MAX_WARNING_ITEMS).join(", ")}, and ${items.length - MAX_WARNING_ITEMS} more (see run summary)`;

export type CanaryWarning = {
  readonly title: string;
  readonly message: string;
};

const guideWarning = (report: GuideImageReport): CanaryWarning | undefined => {
  if (report.error !== undefined) return { title: "Guide image lookup", message: report.error };
  const { actionable, unchecked } = partitionGuideImages(report);
  if (actionable.length === 0 && unchecked.length === 0) return undefined;
  const items = [
    ...actionable.map((row) => `${row.image} (${guideImageFinding(row)})`),
    ...unchecked.map((row) => `${row.image} (${guideImageUncheckedReason(row)})`),
  ];
  return {
    title: "Guide images",
    message: `${actionable.length} actionable, ${unchecked.length} not checked: ${summarizeList(items)}`,
  };
};

/**
 * Aggregates findings to at most one GitHub Actions warning per category so
 * GitHub's 10-annotation-per-step cap never silently hides upstream cycle or EOL alerts.
 */
export const formatCanaryWarnings = (
  lookups: readonly TagLookup[],
  upstream: Partial<UpstreamCycleReport>,
  guide: GuideImageReport,
): readonly CanaryWarning[] => {
  const warnings: CanaryWarning[] = [];
  const eolFindings = upstream.eolFindings ?? [];
  const eol = eolFindings.filter((row) => row.status === "eol");
  if (eol.length > 0) {
    const entireCatalog = [...new Set(eol.filter((row) => row.allVersionsEol).map((row) => row.service))];
    const prefix = entireCatalog.length > 0 ? ` (entire catalog EOL: ${entireCatalog.join(", ")})` : "";
    warnings.push({
      title: "EOL stock services",
      message: `${eol.length} EOL${prefix}: ${summarizeList(eol.map((row) => `${row.service} ${row.version} (${row.eolDate})`))}`,
    });
  }
  const approaching = eolFindings.filter((row) => row.status === "approaching");
  if (approaching.length > 0) {
    warnings.push({
      title: "Approaching EOL stock services",
      message: `${approaching.length} within ${EOL_APPROACHING_DAYS} days: ${summarizeList(approaching.map((row) => `${row.service} ${row.version} (${row.eolDate})`))}`,
    });
  }
  const newer = upstream.findings ?? [];
  if (newer.length > 0) {
    warnings.push({
      title: "Newer upstream cycles",
      message: `${newer.length} newer: ${summarizeList(newer.map((row) => `${row.service} ${row.catalogMax}->${row.cycle}`))}`,
    });
  }
  const stale = lookups.filter((row) => row.verdict === "stale");
  if (stale.length > 0) {
    warnings.push({
      title: "Stale stock images",
      message: `${stale.length} older than ${STALE_AFTER_DAYS} days: ${summarizeList(stale.map((row) => row.tag))}`,
    });
  }
  const unknown = lookups.filter(
    (row): row is Extract<TagLookup, { readonly verdict: "unknown" }> => row.verdict === "unknown",
  );
  if (unknown.length > 0) {
    warnings.push({
      title: "Unknown stock image ages",
      message: `${unknown.length} unknown: ${summarizeList(unknown.map((row) => `${row.tag} (${row.detail})`))}`,
    });
  }
  if (upstream.fetchError !== undefined) {
    warnings.push({ title: "Upstream cycle lookup", message: upstream.fetchError });
  }
  const guideFindings = guideWarning(guide);
  if (guideFindings !== undefined) warnings.push(guideFindings);
  return warnings;
};
