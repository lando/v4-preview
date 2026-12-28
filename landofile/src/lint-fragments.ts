import { containsExpressionOpener } from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import { decideAuthoredValue, includeEntryPath } from "@lando/sdk/landofile/execution-sites";
import { type ConfigLintViolation, LandofileAuthoringFragmentNative } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { analyzeComposeDispositions, analyzeComposeRejections } from "./compose/rejections.ts";
import { authoredStrings } from "./lint-authored-literals.ts";
import { literalShellParameterWarnings } from "./lint-literal-shell-parameter.ts";
import { loadIssueFinding } from "./lint-load-findings.ts";
import { attributeLintIssue } from "./lint-source.ts";
import { pruneRejectedKeys, rejectionViolation, violationsFromSchema } from "./lint-violations.ts";
import { refusesOnlyLoadHelpers } from "./load-expression.ts";
import { refusedValueError } from "./load-expression-refusal.ts";
import {
  acceptsImport,
  assignmentAt,
  containsContextPath,
  templateExpression,
} from "./load-expression-shape.ts";
import { assignmentNameIssue } from "./normalize-environment-sites.ts";
import type { SourceDocument } from "./provenance.ts";
import { isOctalMode } from "./source-coordinates.ts";
import {
  UNSUPPORTED_REMEDIATION,
  scanToolingForUnsupported,
  unsupportedToolingMessage,
} from "./tooling-unsupported.ts";
import { valueAtPath } from "./validation-suggestions.ts";

const refusalViolation = (
  finding: ReturnType<typeof scanToolingForUnsupported>[number],
): ConfigLintViolation => ({
  rule: "landofile.load",
  reason: "NotImplementedError",
  severity: "error",
  path: finding.path,
  message: unsupportedToolingMessage(finding),
  suggestion: finding.remediation ?? UNSUPPORTED_REMEDIATION,
});

/** An included task reports at `tooling.<task>` in its fragment and `tooling.<namespace>:<task>` once composed. */
const sameRefusal = (
  reported: ConfigLintViolation["path"],
  effective: ConfigLintViolation["path"],
): boolean => {
  if (reported.length !== effective.length || reported[0] !== effective[0]) return false;
  const task = (part: string | number | undefined, other: string | number | undefined) =>
    part === other || (effective[0] === "tooling" && String(other).endsWith(`:${String(part)}`));
  return (
    task(reported[1], effective[1]) && reported.slice(2).every((part, index) => part === effective[index + 2])
  );
};

/**
 * True for the load failure the tooling scan raised: its message starts with a scan finding's
 * message, from a fragment finding already reported or from the composed document.
 */
export const isToolingRefusal = (
  composed: unknown,
  reported: readonly ConfigLintViolation[],
  error: { readonly _tag: string; readonly message: string },
) =>
  error._tag === "NotImplementedError" &&
  [
    ...reported
      .filter((violation) => violation.reason === "NotImplementedError")
      .map(({ message }) => message),
    ...scanToolingForUnsupported(composed).map(unsupportedToolingMessage),
  ].some((message) => error.message.startsWith(message));

/**
 * Refused tooling keys in the composed document that no fragment finding already reports, such as
 * a key a merge directive hid from its fragment scan. Each is reported once, at its effective path.
 */
export const unreportedToolingRefusals = (
  composed: unknown,
  reported: readonly ConfigLintViolation[],
  documents: readonly SourceDocument[],
): readonly ConfigLintViolation[] =>
  scanToolingForUnsupported(composed)
    .filter(
      (finding) =>
        !reported.some(
          (violation) =>
            violation.reason === "NotImplementedError" && sameRefusal(violation.path, finding.path),
        ),
    )
    .map((finding) => attributeLintIssue(refusalViolation(finding), "effective", documents));

// An include entry whose own `when` is literally false is never read, so neither is its payload.
const unreadIncludePayload = (document: unknown, path: ConfigLintViolation["path"]): boolean => {
  if (path.length < 3 || path[2] === "when" || !includeEntryPath(path.slice(0, 2))) return false;
  const entry = valueAtPath(document, path.slice(0, 2));
  return isPlainRecord(entry) && entry.when === false;
};

/**
 * A fragment finding about expression text in a string value. Loading refuses or never reads that
 * value; where it refuses, this is loading's finding at the same authored path so the two scopes
 * merge, and in a payload loading never reads there is none. An unexpected key or a finding with its
 * own reason is an independent defect and stays.
 */
const expressionFinding = (
  issue: ReturnType<typeof violationsFromSchema>[number],
  source: SourceDocument,
): ConfigLintViolation | undefined => {
  if (
    issue.kind === "unexpected" ||
    (issue.reason !== undefined &&
      issue.reason !== "unsupported-expression" &&
      issue.reason !== "unsupported-secret-reference")
  )
    return issue;
  const value = valueAtPath(source.document, issue.path);
  if (typeof value !== "string" || !containsExpressionOpener(value)) return issue;
  if (unreadIncludePayload(source.document, issue.path)) return undefined;
  const decision = decideAuthoredValue(value, issue.path, {
    filePath: source.file,
    loads: true,
    document: source.document,
    ...(source.include?.kind === "compose" ? { defaultServiceType: "compose" } : {}),
  });
  if (decision._tag !== "Refused") return issue;
  const { refusal } = decision;
  if (refusal.reason === "expression" && refusal.causes.every(refusesOnlyLoadHelpers)) return issue;
  // Loading reports a deferred scope itself, at the source it visits; a copy here would only repeat it.
  if (refusal.reason === "deferred-scope") return undefined;
  const [loaded] = refusedValueError(
    { sourcePath: source.file, layer: source.layer },
    issue.path,
    refusal,
  ).issues;
  if (loaded === undefined) return issue;
  const finding = loadIssueFinding(loaded);
  return { ...finding, rule: finding.rule ?? "landofile.validation", severity: "error" };
};

// Selection skips variant payloads and can discard unkeyable assignments. Check those
// expressions in the fragment without executing them or relying on a schema failure.
const deferredExpressions = (source: SourceDocument): ConfigLintViolation[] => {
  const issues: ConfigLintViolation[] = [];
  for (const { path, value } of authoredStrings(source.document)) {
    if (!containsExpressionOpener(value)) continue;
    const variant = path[0] === "variants" && typeof path[1] === "number" && path[2] === "config";
    const assignment = assignmentAt(value, path);
    if (assignment?.entry.kind === "invalid") {
      issues.push({ ...assignmentNameIssue(assignment.syntax, value), path, severity: "error" });
      continue;
    }
    if (!variant && assignment?.entry.kind !== "bare") continue;
    const decision = decideAuthoredValue(value, path, {
      filePath: source.file,
      loads: true,
      document: source.document,
    });
    if (decision._tag !== "Refused") continue;
    const { refusal, parsed } = decision;
    if (!variant && refusal.reason !== "key-expression") continue;
    if (refusal.reason === "expression" && parsed && refusal.causes.every(refusesOnlyLoadHelpers)) {
      const expression = templateExpression(parsed.template);
      if (expression && !containsContextPath(expression)) {
        if (expression.kind === "Call" && expression.callee === "import" && !acceptsImport(path))
          issues.push({
            path,
            rule: "landofile.load",
            severity: "error",
            reason: "LandofileImportRefMisuseError",
            message: "import() is not accepted here.",
            suggestion:
              "Use load() for plain values, or move import() into the services.<name>.tls.ca.certs list.",
          });
        continue;
      }
    }
    if (refusal.reason === "deferred-scope") {
      issues.push({
        path,
        rule: "landofile.load",
        reason: "NotImplementedError",
        severity: "error",
        message: refusal.message,
        suggestion: refusal.suggestion,
      });
      continue;
    }
    const [issue] = refusedValueError({ sourcePath: source.file, layer: source.layer }, path, refusal).issues;
    if (issue) {
      const finding = loadIssueFinding(issue);
      issues.push({ ...finding, rule: finding.rule ?? "landofile.validation", severity: "error" });
    }
  }
  return issues;
};

const AMBIGUOUS_DECIMAL_MODES: ReadonlySet<number> = new Set([
  400, 440, 444, 500, 550, 555, 600, 640, 644, 660, 664, 700, 750, 755, 770, 775, 777,
]);

/** Authored permission modes in one Landofile layer, and how to spell the octal the author likely meant. */
const permissionModes = (document: unknown) => {
  const modes: { readonly path: ConfigLintViolation["path"]; readonly quoted: boolean }[] = [];
  for (const { matrixPath, path } of analyzeComposeDispositions(document))
    if (matrixPath === "volumes.tmpfs.mode") modes.push({ path, quoted: false });
    else if (matrixPath === "configs.mode" || matrixPath === "secrets.mode")
      modes.push({ path, quoted: true });
  const services = valueAtPath(document, ["services"]);
  // The disposition walk stops at Lando's own lists and at a build block that holds Lando steps.
  for (const name of isPlainRecord(services) ? Object.keys(services) : [])
    for (const field of [["mounts"], ["build", "secrets"]]) {
      const entries = valueAtPath(document, ["services", name, ...field]);
      for (const index of Array.isArray(entries) ? entries.keys() : [])
        modes.push({ path: ["services", name, ...field, index, "mode"], quoted: true });
    }
  return modes;
};

const decimalModeWarnings = (source: SourceDocument): ConfigLintViolation[] => {
  const variants = valueAtPath(source.document, ["variants"]);
  const modes = [...permissionModes(source.document)];
  if (Array.isArray(variants))
    for (const index of variants.keys()) {
      const prefix = ["variants", index, "config"];
      for (const mode of permissionModes(valueAtPath(source.document, prefix)))
        modes.push({ ...mode, path: [...prefix, ...mode.path] });
    }
  return modes.flatMap(({ path, quoted }) => {
    const value = valueAtPath(source.document, path);
    if (typeof value !== "number" || !AMBIGUOUS_DECIMAL_MODES.has(value)) return [];
    if (isOctalMode(source, path, value)) return [];
    const octal = source.form === "typescript" ? `0o${value}` : quoted ? `"0${value}"` : `0${value}`;
    return [
      attributeLintIssue(
        {
          path,
          severity: "warning",
          message: `Mode ${value} is octal 0${value.toString(8)}.`,
          suggestion: `If you meant 0${value}, write \`${octal}\`.`,
          source: { file: source.file, layer: source.layer, path },
        },
        "fragment",
        [source],
      ),
    ];
  });
};

/** Only a Compose fragment may have `version`, which Lando ignores, or `include`, whose entries loading checks. */
const withoutComposeOnlyKeys = ({ document, include }: SourceDocument): unknown => {
  if (include?.kind !== "compose" || !isPlainRecord(document)) return document;
  const { include: _include, version: _version, ...rest } = document;
  return rest;
};

export const fragmentIssues = (source: SourceDocument): readonly ConfigLintViolation[] => {
  const rejections = analyzeComposeRejections(source.document);
  const pruned = pruneRejectedKeys(withoutComposeOnlyKeys(source), rejections);
  const decoded = Schema.decodeUnknownResult(LandofileAuthoringFragmentNative)(pruned.document, {
    onExcessProperty: "error",
    errors: "all",
  });
  const unsupported = scanToolingForUnsupported(source.document);
  const expressions = deferredExpressions(source);
  const issues = [
    ...expressions,
    ...rejections.map(rejectionViolation),
    ...(Result.isSuccess(decoded)
      ? []
      : violationsFromSchema(decoded.failure.issue, pruned.document, pruned.covered)
          .filter(
            (issue) =>
              !unsupported.some(({ path }) => path.every((part, index) => part === issue.path[index])),
          )
          .filter(
            (issue) =>
              !expressions.some(
                ({ path }) =>
                  path.length === issue.path.length && path.every((part, i) => part === issue.path[i]),
              ),
          )
          .flatMap((issue) => expressionFinding(issue, source) ?? [])),
    ...unsupported.map(refusalViolation),
  ];
  return [
    ...issues.map((issue) =>
      attributeLintIssue(
        { ...issue, source: { file: source.file, layer: source.layer, path: issue.path } },
        "fragment",
        [source],
      ),
    ),
    ...literalShellParameterWarnings(source, issues),
    ...decimalModeWarnings(source),
  ];
};
