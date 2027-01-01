import { LandofileWriteValidationError } from "@lando/sdk/errors";
import { type ValidationIssue, type ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";
import { resolveSelector } from "./dot-path.ts";
import { type ConfigSchemaName, configKeyWriteShape } from "./key-schema.ts";
import { writeValidationErrorFromIssues } from "./write-core.ts";
import { authoredTreesEqual } from "./yaml-verify.ts";

export interface DecodeAttempt {
  readonly label: string;
  readonly issues: readonly ValidationIssue[];
}

interface WriteIssueTarget {
  readonly file: string;
  readonly key: string;
  readonly path: ValidationIssuePath;
}

const redactedIssueMessages = {
  type: "The value has the wrong type.",
  value: "The value does not meet the setting's requirements.",
  missing: "The value is missing a required entry.",
  unexpected: "The value has an unexpected entry.",
  "key-name": "The value has an invalid key name.",
} satisfies Record<NonNullable<ValidationIssue["kind"]>, string>;

// A diagnostic's path, source, and advice can all contain text from the candidate.
const redactCandidateIssue = ({ kind }: ValidationIssue, path: ValidationIssuePath): ValidationIssue =>
  kind === undefined
    ? { path, message: "The resulting config rejected the value." }
    : { path, kind, message: redactedIssueMessages[kind] };

export const redactSerializationFailure = <E>(error: E, target: WriteIssueTarget) => {
  if (
    !(error instanceof LandofileWriteValidationError) ||
    !error.issues.some(({ reason }) => reason === "unrepresentable-value")
  )
    return error;
  return writeValidationErrorFromIssues({
    file: target.file,
    path: target.key,
    issues: [
      {
        path: target.path,
        reason: "unrepresentable-value",
        message: "The value cannot be represented in the config YAML.",
      },
    ],
  });
};

export const redactDecodeAttempts = (attempts: readonly DecodeAttempt[], path: ValidationIssuePath) =>
  attempts.map((attempt) => ({
    ...attempt,
    issues: attempt.issues.map((issue) => redactCandidateIssue(issue, path)),
  }));

export const interpretationLabel = (value: unknown): string => {
  if (typeof value === "string") return "text";
  if (value === null) return "null";
  if (typeof value === "object") return "yaml";
  return typeof value;
};

const issueIdentity = ({ path, message, source }: ValidationIssue): string =>
  JSON.stringify([
    path,
    message,
    source?.layer,
    source?.path,
    source !== undefined && "file" in source ? source.file : undefined,
    source !== undefined && "variable" in source ? source.variable : undefined,
  ]);

/** New issues and issues under an edit block it; only matched, unrelated issues can become warnings. */
export const partitionWriteIssues = (
  issues: readonly ValidationIssue[],
  baseline: readonly ValidationIssue[],
  {
    paths,
    indexedSelectors,
  }: { readonly paths: readonly ValidationIssuePath[]; readonly indexedSelectors: boolean },
) => {
  const existing = new Map(baseline.map((issue) => [issueIdentity(issue), issue]));
  const blocking: ValidationIssue[] = [];
  const remaining: ValidationIssue[] = [];
  for (const issue of issues) {
    const previous = existing.get(issueIdentity(issue));
    if (!previous || paths.some((path) => path.every((segment, index) => issue.path[index] === segment))) {
      blocking.push(issue);
    } else if (indexedSelectors) {
      const { displayPath: _displayPath, suggestion, ...indexed } = issue;
      // Even the baseline selector can name the supplied value on a no-op.
      const advice =
        previous.displayPath === undefined &&
        issue.displayPath === undefined &&
        previous.suggestion === suggestion
          ? previous.suggestion
          : undefined;
      remaining.push(advice === undefined ? indexed : { ...indexed, suggestion: advice });
    } else {
      remaining.push(issue);
    }
  }
  return { blocking, remaining };
};

// Parsing the value differently cannot fix an invalid key name.
export const mergeAttemptIssues = (attempts: readonly DecodeAttempt[]): ValidationIssue[] => {
  const identities = attempts.map((attempt) => new Set(attempt.issues.map(issueIdentity)));
  const seen = new Set<string>();
  const merged: ValidationIssue[] = [];
  for (const attempt of attempts) {
    for (const issue of attempt.issues) {
      const identity = issueIdentity(issue);
      if (seen.has(identity)) continue;
      seen.add(identity);
      merged.push(
        issue.kind === "key-name" || identities.every((set) => set.has(identity))
          ? issue
          : { ...issue, message: `as ${attempt.label}: ${issue.message}` },
      );
    }
  }
  return merged;
};

/** A rejected candidate may have introduced or renamed the entry. Only advertise a
 * selector for the edit target when it still addresses that entry before the write. */
export const originalIssueSelector = (
  issue: ValidationIssue,
  tree: unknown,
  file: string,
): ValidationIssue => {
  const { displayPath, source, ...rest } = issue;
  if (displayPath === undefined || !source || !("file" in source) || source.file !== file) return issue;
  const resolved = resolveSelector(tree, displayPath);
  if (resolved._tag !== "Resolved" || resolved.path.length !== source.path.length) return { ...rest, source };
  // The identity is stable even when a rejected candidate moved it to a different index.
  const sameEntry = resolved.path.every(
    (segment, position) =>
      segment === source.path[position] ||
      (typeof segment === "number" &&
        typeof source.path[position] === "number" &&
        resolved.selected.some((entry) => entry.position === position)),
  );
  return sameEntry ? issue : { ...rest, source };
};

export const failureRemediation = (
  attempts: readonly DecodeAttempt[],
  selector: WriteIssueTarget,
  schema: ConfigSchemaName | undefined,
): string => {
  const issues = attempts.flatMap((attempt) => attempt.issues);
  const retry = "then retry the write. The file was left unchanged.";
  const badName = issues.find(({ kind }) => kind === "key-name");
  if (badName !== undefined) {
    const key = badName.displayPath ?? formatValidationIssuePath(badName.path);
    const fix = badName.suggestion === undefined ? "" : `${badName.suggestion} `;
    return `\`${key}\`: ${badName.message} ${fix}Fix the reported issue(s), ${retry}`;
  }
  const identities = attempts.map((attempt) =>
    JSON.stringify([...new Set(attempt.issues.map(issueIdentity))].sort()),
  );
  // The key's summary explains a value the decoder rejects (any issue with a `kind`). A check past the
  // decoder, such as an unknown command id, says what fits itself; "takes text" would blame the type.
  const schemaRejected = issues.some((issue) => issue.kind !== undefined);
  const shape = schema === undefined ? undefined : configKeyWriteShape(schema, selector.path);
  const suggestion = issues.find((issue) => issue.suggestion !== undefined)?.suggestion;
  const display = issues.find(
    ({ displayPath, source }) =>
      displayPath !== undefined &&
      source &&
      "file" in source &&
      source.file === selector.file &&
      authoredTreesEqual(source.path, selector.path),
  )?.displayPath;
  const takes = shape === undefined ? "" : `\`${display ?? selector.key}\` takes ${shape.summary}. `;
  // A collection was already parsed on a "yaml" attempt. Its child paths may be redacted to the target.
  if (
    shape?.takesCollection &&
    attempts.every(({ label }) => label !== "yaml") &&
    issues.length > 0 &&
    issues.every(({ kind, path }) => kind === "type" && authoredTreesEqual(path, selector.path))
  )
    return `${takes}If you meant to supply a collection, check its structure and parse it with \`--type yaml\`, ${retry}`;
  const fix = suggestion === undefined ? "" : `${suggestion} `;
  const lead = schemaRejected ? takes : fix;
  const typeHint = new Set(identities).size > 1 ? ", or pass `--type` to force how the value is parsed" : "";
  return `${lead}Fix the reported issue(s)${typeHint}, ${retry}`;
};
