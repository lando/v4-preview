import { type ValidationIssue, type ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";
import { resolveSelector } from "./dot-path.ts";
import { type ConfigSchemaName, configKeySummary } from "./key-schema.ts";
import { authoredTreesEqual } from "./yaml-verify.ts";

export interface DecodeAttempt {
  readonly label: string;
  readonly issues: readonly ValidationIssue[];
}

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

/** New issues, plus existing ones under the edited path; an edit that addresses nothing has no path. */
export const blockingIssues = (
  issues: readonly ValidationIssue[],
  baseline: readonly ValidationIssue[],
  paths: readonly ValidationIssuePath[],
): readonly ValidationIssue[] => {
  const existing = new Set(baseline.map(issueIdentity));
  return issues.filter(
    (issue) =>
      !existing.has(issueIdentity(issue)) ||
      paths.some((path) => path.every((segment, index) => issue.path[index] === segment)),
  );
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
  selector: { readonly file: string; readonly key: string; readonly path: ValidationIssuePath },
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
  const summary = schema === undefined ? undefined : configKeySummary(schema, selector.path);
  const suggestion = issues.find((issue) => issue.suggestion !== undefined)?.suggestion;
  const display = issues.find(
    ({ displayPath, source }) =>
      displayPath !== undefined &&
      source &&
      "file" in source &&
      source.file === selector.file &&
      authoredTreesEqual(source.path, selector.path),
  )?.displayPath;
  const takes = summary === undefined ? "" : `\`${display ?? selector.key}\` takes ${summary}. `;
  const fix = suggestion === undefined ? "" : `${suggestion} `;
  const lead = schemaRejected ? takes : fix;
  const typeHint = new Set(identities).size > 1 ? ", or pass `--type` to force how the value is parsed" : "";
  return `${lead}Fix the reported issue(s)${typeHint}, ${retry}`;
};
