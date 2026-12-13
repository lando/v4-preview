#!/usr/bin/env bun
import { appendFile } from "node:fs/promises";
import { reportCode } from "./managed-report-issue.ts";
import { reconcileStockArtifactIssue } from "./stock-artifact-issue.ts";
import {
  DAY_MS,
  type LookupOptions,
  STALE_AFTER_DAYS,
  type TagLookup,
  makeStockArtifactLookup,
} from "./stock-artifact-registry.ts";
import {
  type CatalogEolFinding,
  EOL_APPROACHING_DAYS,
  type UpstreamCycleFinding,
  type UpstreamCycleLookupOptions,
  type UpstreamCycleReport,
  collectStockArtifactUpstreamCycles,
} from "./stock-artifact-upstream-cycles.ts";

const ISO_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;
const MAX_WARNING_ITEMS = 12;

export const runStockArtifactAgeCanary = async (
  options: LookupOptions = {},
): Promise<readonly TagLookup[]> => {
  const { stockArtifactReferences } = await import("./stock-artifact-inventory.ts");
  const lookup = makeStockArtifactLookup(options);
  const rows: TagLookup[] = [];
  for (const ref of stockArtifactReferences()) rows.push(await lookup(ref));
  return rows;
};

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
  upstream: Partial<UpstreamCycleReport> = {},
): string => {
  const findings = upstream.findings ?? [];
  const eolFindings = upstream.eolFindings ?? [];
  const stale = lookups.filter((lookup) => lookup.verdict === "stale");
  const unknown = lookups.filter((lookup) => lookup.verdict === "unknown");
  const fresh = lookups.filter((lookup) => lookup.verdict === "fresh");
  const eolCount = eolFindings.filter((row) => row.status === "eol").length;
  const approachingCount = eolFindings.filter((row) => row.status === "approaching").length;

  const upstreamSummary =
    upstream.fetchError !== undefined
      ? "upstream lifecycle lookup incomplete"
      : `${eolCount} EOL, ${approachingCount} approaching EOL within ${EOL_APPROACHING_DAYS} days, ${findings.length} newer cycles`;
  const productSummary =
    upstream.checkedProducts === undefined ? "" : ` across ${upstream.checkedProducts} upstream products`;

  const lines = [
    "# Stock artifact age canary",
    "",
    "Advisory: stock service catalog images, built-in defaults, and upstream release lifecycles (including PHP Apache, FPM, and CLI bases).",
    "Mutable Docker Hub tags use tag update time. Other registries and digest pins use SHA-256-verified image config creation time (Linux amd64 preferred for an index).",
    "Upstream lifecycles compare mapped stock service catalogs and versioned defaults against endoflife.date (skipping node, Tomcat, and Xdebug, which have their own bump workflows).",
    "This does not replace the stock PHP weekly refresh or rebuild `refresh:true`.",
    "",
    `Checked ${lookups.length} image references (${stale.length} stale, ${unknown.length} unknown, ${fresh.length} fresh)${productSummary}; ${upstreamSummary}. Images older than ${STALE_AFTER_DAYS} days are stale.`,
    "",
    ...formatEolSection(eolFindings, upstream.fetchError),
    "",
    ...formatNewerUpstreamCycles(findings, upstream.fetchError),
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

/**
 * Aggregates findings to at most one GitHub Actions warning per category so
 * GitHub's 10-annotation-per-step cap never silently hides upstream cycle or EOL alerts.
 */
export const formatCanaryWarnings = (
  lookups: readonly TagLookup[],
  upstream: Partial<UpstreamCycleReport> = {},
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
  return warnings;
};

const warning = (title: string, message: string) => {
  const escaped = message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  process.stdout.write(`::warning title=${title}::${escaped}\n`);
};

export const loadNewerUpstreamCycles = async (
  options: UpstreamCycleLookupOptions = {},
): Promise<UpstreamCycleReport> => {
  try {
    return await collectStockArtifactUpstreamCycles(options);
  } catch (error) {
    return {
      findings: [],
      eolFindings: [],
      fetchError: error instanceof Error ? error.message : String(error),
    };
  }
};

if (import.meta.main) {
  const reconcileIssue = process.argv.includes("--reconcile-issue");
  let markdown: string;
  let lookups: readonly TagLookup[] | undefined;
  let upstream: UpstreamCycleReport | undefined;
  try {
    lookups = await runStockArtifactAgeCanary();
    upstream = await loadNewerUpstreamCycles();
    markdown = formatCanarySummary(lookups, Date.now(), upstream);
    for (const item of formatCanaryWarnings(lookups, upstream)) {
      warning(item.title, item.message);
    }
  } catch (error) {
    warning("Stock artifact age canary failed", error instanceof Error ? error.message : String(error));
    markdown = "# Stock artifact age canary\n\nNo image ages reported: see the warning in the job log.\n";
  }
  process.stdout.write(markdown);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    try {
      await appendFile(summaryPath, markdown);
    } catch (error) {
      warning("Stock artifact age canary summary", error instanceof Error ? error.message : String(error));
    }
  }
  if (reconcileIssue && lookups !== undefined && upstream !== undefined) {
    const repo = process.env.GH_REPO ?? process.env.GITHUB_REPOSITORY ?? "";
    try {
      await reconcileStockArtifactIssue({ repo, lookups, upstream, markdown });
    } catch (error) {
      warning("Stock artifact freshness issue", error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
