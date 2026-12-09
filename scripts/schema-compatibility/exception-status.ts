import { type AcceptCompatibilityOptions, findCompatibilityException } from "./accept-exceptions.ts";
import {
  exceptionLocationKey,
  inheritedLocations,
  isUnchangedSinceBase,
  liveExceptions,
  reviewedExceptions,
} from "./exception-liveness.ts";
import { type ExceptionFile, isDraft } from "./exceptions.ts";
import { type SurfaceCompatibilityFinding, needsException } from "./model.ts";

export interface ExceptionReviewInput {
  readonly files: ReadonlyArray<ExceptionFile>;
  readonly baseFiles: ReadonlyArray<ExceptionFile>;
  /** The commit those base files and the findings were read against. */
  readonly baseCommit: string;
  /** Findings after acceptance. */
  readonly findings: ReadonlyArray<SurfaceCompatibilityFinding>;
  readonly stores: AcceptCompatibilityOptions;
}

export interface BlockedFinding {
  readonly finding: SurfaceCompatibilityFinding;
  /** The base file whose approval of this exact change keeps any new exception from accepting it. */
  readonly baseFile: string;
}

export interface RejectedReview {
  readonly finding: SurfaceCompatibilityFinding;
  /** The working file whose live exception names this finding but was refused by a persisted-store check. */
  readonly file: string;
}

export interface PartlyInheritedFile {
  readonly file: string;
  /** Locations in the file that the base already approves and that therefore accept nothing. */
  readonly inherited: number;
}

export interface ExceptionAssessment {
  readonly blocked: ReadonlyArray<BlockedFinding>;
  readonly rejected: ReadonlyArray<RejectedReview>;
  /** Pending findings that only a new, justified exception can accept. */
  readonly draftable: ReadonlyArray<SurfaceCompatibilityFinding>;
  /** Justified files identical to the base file at the same path. */
  readonly unchanged: ReadonlyArray<string>;
  readonly partlyInherited: ReadonlyArray<PartlyInheritedFile>;
  /** Working draft paths in path order; the fixer keeps the first. */
  readonly drafts: ReadonlyArray<string>;
}

export const assessExceptions = (input: ExceptionReviewInput): ExceptionAssessment => {
  const inherited = inheritedLocations(input.baseFiles);
  const reviewed = reviewedExceptions(liveExceptions(input.files, input.baseFiles));
  const blocked: BlockedFinding[] = [];
  const rejected: RejectedReview[] = [];
  const draftable: SurfaceCompatibilityFinding[] = [];
  for (const finding of input.findings.filter(needsException)) {
    const baseFile = inherited.get(exceptionLocationKey(finding, finding));
    if (baseFile !== undefined) {
      blocked.push({ finding, baseFile });
      continue;
    }
    const review = findCompatibilityException(reviewed, finding.surface, finding);
    if (review !== undefined) rejected.push({ finding, file: review.file });
    else draftable.push(finding);
  }
  const justified = input.files.filter((file) => !isDraft(file));
  const unchanged = justified.filter((file) => isUnchangedSinceBase(file, input.baseFiles));
  const partlyInherited = justified
    .filter((file) => !unchanged.includes(file))
    .map((file) => ({
      file: file.path,
      inherited: file.changes.flatMap((change) =>
        change.locations.filter((location) => inherited.has(exceptionLocationKey(change, location))),
      ).length,
    }))
    .filter((entry) => entry.inherited > 0);
  return {
    blocked,
    rejected,
    draftable,
    unchanged: unchanged.map((file) => file.path),
    partlyInherited,
    drafts: input.files
      .filter(isDraft)
      .map((file) => file.path)
      .sort(),
  };
};
