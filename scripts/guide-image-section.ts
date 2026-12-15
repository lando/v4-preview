import {
  type GuideImageCheckRow,
  type GuideImageReport,
  guideImageFinding,
  guideImageUncheckedReason,
  partitionGuideImages,
} from "./guide-image-report.ts";
import { reportCode } from "./managed-report-issue.ts";

const MAX_GUIDE_LIST = 4;

const fixtureGuideId = (file: string): string => /^docs\/guides\/(.+?)\/fixtures\//u.exec(file)?.[1] ?? file;

const renderGuideReferences = (row: GuideImageCheckRow): string => {
  const guides = [...new Set(row.fixtures.map(fixtureGuideId))].sort();
  const shown = guides.slice(0, MAX_GUIDE_LIST);
  const rendered = shown.map((guide) => reportCode(guide, { table: true })).join(", ");
  const remaining = guides.length - shown.length;
  return remaining > 0 ? `${rendered} (+${remaining} more)` : rendered;
};

export const formatGuideImagesSection = (report: GuideImageReport): readonly string[] => {
  const lines = ["## Guide images", ""];
  if (report.error !== undefined) {
    lines.push(`Not checked: ${reportCode(report.error)}`);
    return lines;
  }
  const { actionable, unchecked, current } = partitionGuideImages(report);
  lines.push(
    "Third-party images pinned in executable guide fixtures. A same-shape newer tag is a candidate, not a vetted upgrade; majors (such as solr:10 or pgvector:pg18), dated tags such as Selenium builds, and registry moves need manual review. Pins are never changed automatically.",
    "",
    `### Actionable (${actionable.length})`,
    "",
  );
  if (actionable.length === 0) {
    lines.push("None.");
  } else {
    lines.push("| Image | Finding | Guides |", "| --- | --- | --- |");
    for (const row of actionable) {
      lines.push(
        `| ${reportCode(row.image, { table: true })} | ${reportCode(guideImageFinding(row), { table: true })} | ${renderGuideReferences(row)} |`,
      );
    }
  }
  lines.push("", `### Not checked (${unchecked.length})`, "");
  if (unchecked.length === 0) {
    lines.push("None.");
  } else {
    lines.push("| Image | Reason |", "| --- | --- |");
    for (const row of unchecked) {
      lines.push(
        `| ${reportCode(row.image, { table: true })} | ${reportCode(guideImageUncheckedReason(row), { table: true })} |`,
      );
    }
  }
  lines.push("", `### Current (${current.length})`, "");
  if (current.length === 0) {
    lines.push("None.");
  } else {
    lines.push(
      "<details>",
      `<summary>Show ${current.length} current guide images</summary>`,
      "",
      "| Image | Observation | Guides |",
      "| --- | --- | --- |",
      ...current.map(
        (row) =>
          `| ${reportCode(row.image, { table: true })} | ${reportCode(row.age?.verdict ?? row.status, { table: true })} | ${renderGuideReferences(row)} |`,
      ),
      "",
      "</details>",
    );
  }
  return lines;
};
