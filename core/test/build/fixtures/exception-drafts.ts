import type { AcceptCompatibilityOptions } from "../../../../scripts/schema-compatibility/accept-exceptions.ts";
import { planExceptionRewrite } from "../../../../scripts/schema-compatibility/exception-rewrite.ts";
import type { ExceptionReviewInput } from "../../../../scripts/schema-compatibility/exception-status.ts";
import {
  EXCEPTIONS_DIRECTORY,
  type ExceptionFile,
  parseExceptionFile,
} from "../../../../scripts/schema-compatibility/exceptions.ts";
import type {
  CompatibilityChange,
  CompatibilityException,
  CompatibilityLocation,
  SurfaceCompatibilityFinding,
} from "../../../../scripts/schema-compatibility/model.ts";

export const BASE_COMMIT = "0".repeat(40);

export const fingerprint = (digit: string): string => `sha256:${digit.repeat(64)}`;
export const at = (surface: string, path = "$"): CompatibilityLocation => ({ surface, path });
export const change = (digit: string, ...locations: CompatibilityLocation[]): CompatibilityChange => ({
  fingerprint: fingerprint(digit),
  changeKind: "property-removed",
  locations,
});
export const exceptionFile = (
  name: string,
  justification: string,
  ...changes: CompatibilityChange[]
): ExceptionFile => ({ path: `${EXCEPTIONS_DIRECTORY}/${name}.json`, justification, changes });

/** A breaking property removal at one location; a justification marks it accepted by a review. */
export const finding = (
  digit: string,
  location: CompatibilityLocation,
  justification?: string,
): SurfaceCompatibilityFinding => ({
  verdict: "breaking",
  changeKind: "property-removed",
  message: "A property was removed.",
  fingerprint: fingerprint(digit),
  ...location,
  ...(justification === undefined ? { accepted: false } : { accepted: true, justification }),
});

/** The changes `fix:compat-exceptions` drafts for these findings in an empty exception directory. */
export const draftedChanges = (
  findings: ReadonlyArray<SurfaceCompatibilityFinding>,
  stores: AcceptCompatibilityOptions = {},
): ReadonlyArray<CompatibilityChange> => {
  const plan = rewrite({ findings, stores });
  const draft = plan.writes.find(({ path }) => path === plan.draft);
  return draft === undefined ? [] : parseExceptionFile(draft.content, draft.path).changes;
};

export const justify = (
  changes: ReadonlyArray<CompatibilityChange>,
  justification: string,
): ReadonlyArray<CompatibilityException> => changes.map((change) => ({ ...change, justification }));

/** Plans a rewrite over an otherwise empty directory and base. */
export const rewrite = (input: Partial<ExceptionReviewInput>) =>
  planExceptionRewrite({
    files: [],
    baseFiles: [],
    baseCommit: BASE_COMMIT,
    findings: [],
    stores: {},
    ...input,
  });

/** Parses the file a plan writes at `path`, failing when it writes none. */
export const writtenFile = (plan: ReturnType<typeof planExceptionRewrite>, path: string | undefined) => {
  const written = plan.writes.find((entry) => entry.path === path);
  if (written === undefined) throw new Error(`expected a write to ${path}`);
  return parseExceptionFile(written.content, written.path);
};
