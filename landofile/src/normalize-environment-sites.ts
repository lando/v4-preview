import { LandofileValidationError } from "@lando/sdk/errors";
import {
  type InvalidAssignmentList,
  type ValueOrigins,
  classifyAssignmentEntry,
  isPlainRecord,
  normalizeEnvironmentSites as normalizeSites,
} from "@lando/sdk/landofile";
import { decideAuthoredValue } from "@lando/sdk/landofile/execution-sites";
import { BuildBlock, ServiceConfig, ToolingEnvironment } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { authoredSiteId } from "./compiled-sites.ts";
import { refusedValueError } from "./load-expression-refusal.ts";
import { type LoadFailureRecorder, createLoadFailureRecorder, finishLoadStage } from "./load-failures.ts";
import type { AuthoredDocument, AuthoredOrigin, SourceDocument } from "./provenance.ts";
import { issueCoordinates } from "./source-coordinates.ts";
import { landofileIssuesFromSchema, valueAtPath } from "./validation-suggestions.ts";

export { normalizeSites as normalizeEnvironmentSites };

export const normalizeAssignmentDocument = (document: AuthoredDocument): AuthoredDocument => {
  const normalized = normalizeSites({ value: document.value, origins: document.provenance.origins });
  return {
    value: isPlainRecord(normalized.value) ? normalized.value : document.value,
    provenance: { ...document.provenance, origins: normalized.origins },
  };
};

type AssignmentSyntax = InvalidAssignmentList<AuthoredOrigin>["syntax"];
const assignmentField = (syntax: AssignmentSyntax) => (syntax === "args" ? "build.args" : syntax);
const assignmentMessage = (syntax: AssignmentSyntax) =>
  syntax === "labels"
    ? "Use a label name or a nonreserved KEY=value entry."
    : `Each ${assignmentField(syntax)} list entry must use KEY=value with a nonempty, nonreserved name.`;

const isLiteral = (origin: ValueOrigins<AuthoredOrigin>) =>
  origin.generatedPath !== undefined || origin.literalText === true;

const assignmentIssues = (
  syntax: AssignmentSyntax,
  value: readonly unknown[],
  origins?: ValueOrigins<AuthoredOrigin>,
) => {
  // Diagnose the list payload, not an enclosing directive or the normalized map.
  const schema = { environment: ToolingEnvironment, labels: ServiceConfig.fields.labels, args: BuildBlock }[
    syntax
  ];
  const payload = syntax === "args" ? { args: value } : value;
  const decoded = Schema.decodeUnknownResult(schema)(payload, { errors: "all", onExcessProperty: "error" });
  const issues = new Map<number, ReturnType<typeof landofileIssuesFromSchema>[number]>();
  if (Result.isFailure(decoded)) {
    // Keep the decoder's indices and reasons, but offer repairs only from authored text.
    const evidence =
      origins === undefined
        ? value
        : value.map((entry, index) =>
            isLiteral(origins.children.get(index) ?? origins) ? undefined : entry,
          );
    for (const issue of landofileIssuesFromSchema(
      decoded.failure.issue,
      syntax === "args" ? { args: evidence } : evidence,
    )) {
      const index = issue.path.at(-1);
      if (typeof index === "number" && !issues.has(index)) issues.set(index, issue);
    }
  }
  return issues;
};

export const assignmentNameIssue = (syntax: AssignmentSyntax, value: string) => ({
  message: assignmentMessage(syntax),
  ...assignmentIssues(syntax, [value]).get(0),
  rule: "landofile.validation" as const,
});

const assignmentFindings = (
  { value, origins, syntax, invalid }: InvalidAssignmentList<AuthoredOrigin>,
  documents: readonly SourceDocument[],
  onlyExpressions: boolean,
) => {
  const issues = onlyExpressions ? undefined : assignmentIssues(syntax, value, origins);
  const message = assignmentMessage(syntax);
  return invalid.flatMap((index) => {
    const origin = origins.children.get(index) ?? origins;
    const { source, generatedPath } = origin;
    const path = generatedPath === undefined ? source.path : [...source.path, ...generatedPath];
    const id = JSON.stringify([authoredSiteId(source), generatedPath ?? []]);
    const authored = documents.find(({ file, layer }) => file === source.file && layer === source.layer);
    const item = authored === undefined ? value[index] : valueAtPath(authored.document, source.path);
    const decision =
      !isLiteral(origin) && typeof item === "string" && classifyAssignmentEntry(item, syntax).kind === "bare"
        ? decideAuthoredValue(item, source.path, { filePath: source.file })
        : undefined;
    const coordinates = { path, source, ...issueCoordinates(source, documents) };
    const keyIssue =
      decision?._tag === "Refused" && decision.refusal.reason === "key-expression"
        ? refusedValueError({ sourcePath: source.file, layer: source.layer }, source.path, decision.refusal)
            .issues[0]
        : undefined;
    if (keyIssue === undefined && onlyExpressions) return [];
    const issue = keyIssue ?? { message, ...issues?.get(index), rule: "landofile.validation" as const };
    return [{ id, issue: { ...issue, ...coordinates } }];
  });
};

/** Discover surviving lists once the caller's effective document is known. */
export const recordInvalidAssignments = (
  document: AuthoredDocument,
  recorder: LoadFailureRecorder,
  view: "strict" | "merged" = "strict",
) => {
  const { documents, origins } = document.provenance;
  const record = (list: InvalidAssignmentList<AuthoredOrigin>, onlyExpressions: boolean) => {
    recorder.recordAssignments(
      assignmentFindings(list, documents, onlyExpressions),
      ({ issue: first }, fresh) => {
        const error = new LandofileValidationError({
          file: first.source.file,
          message: first.rule === "unsupported-expression" ? first.message : assignmentMessage(list.syntax),
          issues: fresh.map(({ issue }) => issue),
          remediation:
            first.suggestion ?? `Use KEY=value entries or a mapping for ${assignmentField(list.syntax)}.`,
        });
        recorder.record(error, { kind: "local", source: first.source, assignment: true });
      },
    );
  };
  const visit = (node: ValueOrigins<AuthoredOrigin>) => {
    if (node.deleted) return;
    for (const list of node.unkeyed ?? []) record(list, false);
    for (const child of node.children.values()) visit(child);
  };
  visit(origins);
  // Do not replace the merged view's raw lists while checking deferred key-expression refusals.
  if (view === "merged") normalizeSites({ value: document.value, origins }, (list) => record(list, true));
};

export const checkInvalidAssignments = (
  document: AuthoredDocument,
  recorder?: LoadFailureRecorder,
  view: "strict" | "merged" = "strict",
) => {
  const failures = recorder ?? createLoadFailureRecorder();
  recordInvalidAssignments(document, failures, view);
  return recorder === undefined
    ? finishLoadStage(document.provenance.origins.source.file, failures)
    : Effect.void;
};
