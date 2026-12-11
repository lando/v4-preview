import type { SchemaCompatibilityResult } from "../check-schema-compatibility.ts";
import { SCHEMA_ARTIFACT_FAMILIES } from "../schema-compatibility-artifacts.ts";
import type { ExceptionRewritePlan } from "./exception-rewrite.ts";
import { type BlockedFinding, type RejectedReview, assessExceptions } from "./exception-status.ts";
import type { SurfaceCompatibilityFinding } from "./model.ts";

const FIX_COMMAND = "bun run fix:compat-exceptions";

const write = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const formatFinding = (entry: SurfaceCompatibilityFinding): string => {
  const status = entry.accepted ? `ACCEPTED ${entry.verdict.toUpperCase()}` : entry.verdict.toUpperCase();
  const justification = entry.justification === undefined ? "" : ` Accepted: ${entry.justification}`;
  return `${status} ${entry.surface} ${entry.changeKind} ${entry.path}: ${entry.message}${justification}`;
};

const formatBlocked = ({ finding, baseFile }: BlockedFinding): string =>
  `BLOCKED ${finding.surface} ${finding.changeKind} ${finding.path}: this exact change is already approved at the base by ${baseFile}. An exception present at the base accepts nothing, so it cannot be approved again until ${baseFile} is removed on the base branch. Land that removal first, then rerun.`;

const formatRejected = ({ finding, file }: RejectedReview): string =>
  `REJECTED REVIEW ${finding.surface} ${finding.changeKind} ${finding.path}: ${file} already reviews this change, but the check refused it. Fix what the finding above says in ${file} (bump the store version or correct persistedState); no new exception is needed.`;

export const printCheck = (result: SchemaCompatibilityResult): void => {
  const assessment = assessExceptions(result.review);
  for (const skip of result.skips) {
    write(
      `SKIPPED ${SCHEMA_ARTIFACT_FAMILIES[skip.family].label}: base ${skip.baseRef} predates ${skip.generatorPath}; skipped ${skip.count} current surfaces. Compare against a base containing this generator once it lands (LANDO_SCHEMA_COMPATIBILITY_BASE_REF=<ref>).`,
    );
  }
  for (const entry of result.findings) write(formatFinding(entry));
  for (const entry of assessment.blocked) write(formatBlocked(entry));
  for (const entry of assessment.rejected) write(formatRejected(entry));
  for (const entry of assessment.partlyInherited) {
    write(
      `WARNING ${entry.file}: ${entry.inherited} location(s) are already approved at the base; they accept nothing here and need no action.`,
    );
  }
  for (const entry of result.unused) {
    write(
      `WARNING ${entry.file}: exception ${entry.fingerprint} at ${entry.surface} ${entry.path} accepted no finding; delete it if the change no longer needs it.`,
    );
  }
  const counts = {
    compatible: result.findings.filter((entry) => entry.verdict === "compatible" && !entry.accepted).length,
    breaking: result.findings.filter((entry) => entry.verdict === "breaking" && !entry.accepted).length,
    unknown: result.findings.filter((entry) => entry.verdict === "unknown" && !entry.accepted).length,
    accepted: result.findings.filter((entry) => entry.accepted).length,
    skipped: result.skips.reduce((total, skip) => total + skip.count, 0),
  };
  write(
    `[schema-compatibility] base=${result.baseRef}@${result.baseCommit.slice(0, 12)} compatible=${counts.compatible} breaking=${counts.breaking} unknown=${counts.unknown} accepted=${counts.accepted} skipped=${counts.skipped}`,
  );
};

export const printReviewInstruction = (result: SchemaCompatibilityResult): void => {
  const { draftable, drafts } = assessExceptions(result.review);
  if (draftable.length === 0) {
    for (const draft of drafts) {
      write(`WARNING ${draft}: stale draft; no finding needs a new exception. ${FIX_COMMAND} deletes it.`);
    }
    return;
  }
  write(
    `[schema-compatibility] ${draftable.length} finding(s) need a reviewed exception. Run ${FIX_COMMAND}, then write the justification in the draft file it creates.`,
  );
  for (const draft of drafts) write(`[schema-compatibility] ${draft} has no justification.`);
};

export const printRewrite = (plan: ExceptionRewritePlan, ok: boolean): void => {
  for (const entry of plan.deletes) {
    const why = entry.reason === "unchanged-since-base" ? "unchanged since the base" : "stale draft";
    write(`DELETED ${entry.path} (${why})`);
  }
  for (const { path } of plan.writes) write(`WROTE ${path}`);
  if (plan.draft !== undefined) {
    write(`[schema-compatibility] Next: write the justification in ${plan.draft}.`);
  } else if (!ok) {
    write(
      "[schema-compatibility] No draft written: the failing findings above need the fixes they name, not a new exception.",
    );
  } else {
    write("[schema-compatibility] No change needs review.");
  }
};
