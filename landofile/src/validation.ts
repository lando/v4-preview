import { dirname, isAbsolute, relative } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { LandofileParseError, LandofileValidationError } from "@lando/sdk/errors";
import { isPlainRecord, valueOriginAt } from "@lando/sdk/landofile";
import {
  LandofileLayer,
  LandofileShape,
  type ValidationIssue,
  type ValidationIssuePath,
  routerPortPairIssues,
  schemaIssueLeaves,
  validationIssuesFromCause,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import type { LandofileProvenance, SourceDocument } from "./provenance.ts";
import { issueCoordinates } from "./source-coordinates.ts";
import { excludedVariantField, landofileIssuesFromSchema, valueAtPath } from "./validation-suggestions.ts";
import { isValidSemverRange } from "./version-constraint.ts";

export {
  pathHasPrefix,
  pathsOverlap,
  probeTargetIsBlocked,
  unavailableEntryPath,
} from "./validation-path.ts";

export const getLandofileValueSource = (
  provenance: LandofileProvenance | undefined,
  path: ValidationIssuePath,
) => (provenance === undefined ? undefined : valueOriginAt(provenance.origins, path).source);

/** A planner path may refer to generated state, not to a child of an authored value. */
export const getExactLandofileValueSource = (
  provenance: LandofileProvenance | undefined,
  path: ValidationIssuePath,
) => {
  let origin = provenance?.origins;
  for (const key of path) origin = origin?.children.get(key);
  return origin?.source;
};

export const primaryIssueFile = (issues: readonly ValidationIssue[], fallback: string): string => {
  const source = issues[0]?.source;
  return source !== undefined && "file" in source ? source.file : fallback;
};
const COMPOSE_REMEDIATION =
  "Compose compatibility is limited to the supported subset; move provider-native keys under providers.<provider-id> or use config translation.";

const AUTHORED_LAYERS: ReadonlySet<string> = new Set(LandofileLayer.literals);

const isAuthoredSource = (issue: ValidationIssue): boolean =>
  issue.source === undefined || AUTHORED_LAYERS.has(issue.source.layer);

// Human-facing path only: structured source.file / error.file stay raw.
const isTerminalControl = (codePoint: number): boolean =>
  (codePoint >= 0x00 && codePoint <= 0x1f) || (codePoint >= 0x7f && codePoint <= 0x9f);

const escapeHumanPath = (path: string): string =>
  Array.from(path, (character) => {
    const codePoint = character.codePointAt(0);
    return codePoint !== undefined && isTerminalControl(codePoint)
      ? `\\u${codePoint.toString(16).padStart(4, "0")}`
      : character;
  }).join("");

const displayPath = (file: string, appRoot: string): string => {
  const candidate = relative(appRoot, file);
  const shown = candidate.length === 0 || isAbsolute(candidate) ? file : candidate;
  return escapeHumanPath(shown);
};

const defectList = new Intl.ListFormat("en", { type: "conjunction" });
const issueFraming = ({
  unknown,
  names,
  values,
}: {
  readonly unknown: boolean;
  readonly names: boolean;
  readonly values: boolean;
}) => ({
  defects: defectList.format([
    ...(unknown ? ["unknown keys"] : []),
    ...(names ? ["invalid key names"] : []),
    ...(values ? ["invalid values"] : []),
  ]),
  remediation: [
    ...(unknown ? ["Remove unknown keys or correct their spelling."] : []),
    ...(names ? ["Correct each listed key name."] : []),
    ...(values ? ["Fix each listed value."] : []),
  ],
});

const defaultHeadline = (issues: readonly ValidationIssue[], appRoot: string, defects: string): string => {
  if (issues.every(isAuthoredSource)) return `Landofile has ${defects}`;

  const first = issues[0]?.source;
  if (first?.layer !== "project-file") return `Configuration has ${defects}`;
  let multipleFiles = false;
  for (const { source } of issues) {
    if (source?.layer !== "project-file") return `Configuration has ${defects}`;
    if (source.file !== first.file) multipleFiles = true;
  }
  return multipleFiles
    ? `Project files have ${defects}`
    : `${displayPath(first.file, appRoot)} has ${defects}`;
};

export const landofileValidationError = (
  file: string,
  issues: readonly ValidationIssue[],
  framing?: {
    readonly headline?: string;
    readonly remediation?: string;
    /** Canonical app root for human project-file paths. Defaults to dirname(file). */
    readonly appRoot?: string;
    readonly documents?: readonly SourceDocument[];
  },
): LandofileValidationError => {
  const appRoot = framing?.appRoot ?? dirname(file);
  let { headline, remediation } = framing ?? {};
  if (headline === undefined || remediation === undefined) {
    const hasNames = issues.some(({ kind }) => kind === "key-name");
    const defaults = issueFraming({
      unknown: hasNames && issues.some(({ kind }) => kind === "unexpected"),
      names: hasNames,
      values: !hasNames || issues.some(({ kind }) => kind !== "key-name" && kind !== "unexpected"),
    });
    headline ??= defaultHeadline(issues, appRoot, defaults.defects);
    remediation ??= defaults.remediation.join(" ");
  }
  const documents = framing?.documents;
  return new LandofileValidationError({
    file: primaryIssueFile(issues, file),
    issues:
      documents === undefined
        ? issues
        : issues.map((issue) => ({ ...issue, ...issueCoordinates(issue.source, documents) })),
    remediation,
    message: `${headline} (${issues.length} ${issues.length === 1 ? "issue" : "issues"}).`,
  });
};

const authoredValueAt =
  (provenance: LandofileProvenance) =>
  (path: ValidationIssuePath): unknown => {
    const source = getExactLandofileValueSource(provenance, path);
    const document = provenance.documents.find(
      (candidate) => candidate.file === source?.file && candidate.layer === source.layer,
    );
    return document === undefined || source === undefined
      ? undefined
      : valueAtPath(document.document, source.path);
  };

interface ValidationErrorOptions {
  readonly provenance?: LandofileProvenance | undefined;
  /** Keeps only the issues at these paths; headline, count, and primary file follow the survivors. */
  readonly keep?: (path: ValidationIssuePath) => boolean;
}

export const validationErrorFromCause = (
  file: string,
  parsed: unknown,
  cause: unknown,
  { provenance, keep = () => true }: ValidationErrorOptions = {},
) => {
  const leaves = (
    Schema.isSchemaError(cause) ? schemaIssueLeaves(cause.issue, [], { input: parsed }) : []
  ).filter((leaf) => keep(leaf.path.map((part) => (typeof part === "number" ? part : String(part)))));
  const unknown = leaves.filter(
    (issue) => issue._tag === "Unexpected" && excludedVariantField(issue.path) === undefined,
  );
  const origins = provenance === undefined ? undefined : provenance.origins;
  const issues = (
    Schema.isSchemaError(cause)
      ? landofileIssuesFromSchema(cause.issue, parsed, {
          ...(provenance === undefined ? {} : { authoredValueAt: authoredValueAt(provenance) }),
        })
      : validationIssuesFromCause(cause, { fallback: "Invalid Landofile." })
  )
    .filter((issue) => keep(issue.path))
    .map((issue) => ({
      ...issue,
      ...(origins === undefined ? {} : { source: valueOriginAt(origins, issue.path).source }),
    }));
  const names = leaves.filter(({ kind }) => kind === "key-name");
  const hasValues = leaves.length === 0 || leaves.length !== unknown.length + names.length;
  const { defects, remediation } = issueFraming({
    unknown: unknown.length > 0,
    names: names.length > 0,
    values: hasValues,
  });
  const compose = unknown.filter(
    (issue) =>
      issue.path[0] === "services" &&
      valueAtPath(parsed, ["services", String(issue.path[1]), "type"]) === "compose",
  );
  let headline = `Landofile has ${defects}`;
  if (unknown.length > 0 && names.length === 0 && !hasValues) {
    headline =
      compose.length === unknown.length
        ? "Landofile contains unsupported Compose-subset keys"
        : compose.length > 0
          ? "Landofile contains unsupported service keys"
          : "Landofile contains unknown keys";
  }
  return landofileValidationError(file, issues, {
    headline,
    remediation: (compose.length === 0 ? remediation : [...remediation, COMPOSE_REMEDIATION]).join(" "),
    ...(provenance && { documents: provenance.documents }),
  });
};

export const validateLandofile = (
  file: string,
  parsed: unknown,
  provenance?: LandofileProvenance,
): Effect.Effect<typeof LandofileShape.Type, LandofileParseError | LandofileValidationError> => {
  const range = isPlainRecord(parsed) ? parsed.lando : undefined;
  if (typeof range === "string" && !isValidSemverRange(range)) {
    return Effect.fail(
      new LandofileParseError({
        message: `Landofile "lando:" is not a valid semver range: "${range}". Use npm semver syntax such as ">=4.1 <5", "^4", or "4.x".`,
        filePath: file,
        line: undefined,
        column: undefined,
        remediation: `Edit the lando: field in ${file} to a valid npm semver range such as ">=4.1 <5", "^4", or "4.x".`,
      }),
    );
  }
  return Schema.decodeUnknownEffect(LandofileShape)(parsed, {
    onExcessProperty: "error",
    errors: "all",
  }).pipe(
    mapFailures((cause) => validationErrorFromCause(file, parsed, cause, { provenance })),
    Effect.flatMap((decoded) => {
      if (decoded.router === undefined) return Effect.succeed(decoded);
      const routerIssues = routerPortPairIssues(decoded.router);
      if (routerIssues.length === 0) return Effect.succeed(decoded);
      const origins = provenance?.origins;
      const attributed = routerIssues.map((issue) => ({
        ...issue,
        ...(origins === undefined ? {} : { source: valueOriginAt(origins, issue.path).source }),
      }));
      return Effect.fail(
        landofileValidationError(file, attributed, {
          ...(provenance && { documents: provenance.documents }),
        }),
      );
    }),
  );
};
