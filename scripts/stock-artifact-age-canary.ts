#!/usr/bin/env bun
import { appendFile } from "node:fs/promises";
import { redactErrorMessage } from "./_maintenance-http.ts";
import { type GuideImageReport, loadGuideImages } from "./guide-image-report.ts";
import { reconcileStockArtifactIssue } from "./stock-artifact-issue.ts";
import { type LookupOptions, type TagLookup, makeStockArtifactLookup } from "./stock-artifact-registry.ts";
import { formatCanarySummary, formatCanaryWarnings } from "./stock-artifact-report.ts";
import {
  type UpstreamCycleLookupOptions,
  type UpstreamCycleReport,
  collectStockArtifactUpstreamCycles,
} from "./stock-artifact-upstream-cycles.ts";

export const runStockArtifactAgeCanary = async (
  options: LookupOptions = {},
): Promise<readonly TagLookup[]> => {
  const { stockArtifactReferences } = await import("./stock-artifact-inventory.ts");
  const lookup = makeStockArtifactLookup(options);
  const rows: TagLookup[] = [];
  for (const ref of stockArtifactReferences()) rows.push(await lookup(ref));
  return rows;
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
      fetchError: redactErrorMessage(error),
    };
  }
};

if (import.meta.main) {
  const reconcileIssue = process.argv.includes("--reconcile-issue");
  let markdown: string;
  let lookups: readonly TagLookup[] | undefined;
  let upstream: UpstreamCycleReport | undefined;
  let guide: GuideImageReport | undefined;
  try {
    // The lookups are independent. Running them together bounds the run by the longest budget
    // (stock images, 12 minutes) instead of their sum, inside the workflow's 20-minute timeout.
    [lookups, upstream, guide] = await Promise.all([
      runStockArtifactAgeCanary(),
      loadNewerUpstreamCycles(),
      loadGuideImages(),
    ]);
    markdown = formatCanarySummary(lookups, Date.now(), upstream, guide);
    for (const item of formatCanaryWarnings(lookups, upstream, guide)) {
      warning(item.title, item.message);
    }
  } catch (error) {
    warning("Stock artifact age canary failed", redactErrorMessage(error));
    markdown = "# Stock artifact age canary\n\nNo image ages reported: see the warning in the job log.\n";
  }
  process.stdout.write(markdown);
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    try {
      await appendFile(summaryPath, markdown);
    } catch (error) {
      warning("Stock artifact age canary summary", redactErrorMessage(error));
    }
  }
  if (reconcileIssue && lookups !== undefined && upstream !== undefined && guide !== undefined) {
    const repo = process.env.GH_REPO ?? process.env.GITHUB_REPOSITORY ?? "";
    try {
      await reconcileStockArtifactIssue({ repo, lookups, upstream, guide, markdown });
    } catch (error) {
      warning("Stock artifact freshness issue", redactErrorMessage(error));
      process.exitCode = 1;
    }
  }
}
