import { SchemaCompatibilityInputError } from "../schema-compatibility-artifacts.ts";
import { type ExceptionFile, isDraft, serializeExceptionFile } from "./exceptions.ts";
import {
  type CompatibilityChange,
  type CompatibilityException,
  type CompatibilityLocation,
  type SurfaceCompatibilityFinding,
  needsException,
} from "./model.ts";

/** Identity of one approval: a change at one surface path, whatever file or justification holds it. */
export const exceptionLocationKey = (
  change: Pick<CompatibilityChange, "fingerprint" | "changeKind">,
  location: CompatibilityLocation,
): string => JSON.stringify([change.fingerprint, change.changeKind, location.surface, location.path]);

/** Base drafts approve nothing. */
export const inheritedLocations = (baseFiles: ReadonlyArray<ExceptionFile>): ReadonlyMap<string, string> =>
  new Map(
    baseFiles
      .filter((file) => !isDraft(file))
      .flatMap((file) =>
        file.changes.flatMap((change) =>
          change.locations.map((location) => [exceptionLocationKey(change, location), file.path] as const),
        ),
      ),
  );

export const isUnchangedSinceBase = (
  file: ExceptionFile,
  baseFiles: ReadonlyArray<ExceptionFile>,
): boolean => {
  const base = baseFiles.find((candidate) => candidate.path === file.path);
  return base !== undefined && serializeExceptionFile(base) === serializeExceptionFile(file);
};

export interface LiveCompatibilityException extends CompatibilityException {
  readonly file: string;
}

/**
 * Working-tree exceptions reduced to the approvals this diff adds; drafts
 * included. `coverage` keeps every location the change names, so dropping an
 * inherited one never changes which persisted stores the review covers.
 */
export const liveExceptions = (
  workingFiles: ReadonlyArray<ExceptionFile>,
  baseFiles: ReadonlyArray<ExceptionFile>,
): ReadonlyArray<LiveCompatibilityException> => {
  const inherited = inheritedLocations(baseFiles);
  return workingFiles.flatMap((file) =>
    file.changes.flatMap((change) => {
      const locations = change.locations.filter(
        (location) => !inherited.has(exceptionLocationKey(change, location)),
      );
      return locations.length === 0
        ? []
        : [
            {
              ...change,
              locations,
              coverage: change.locations,
              justification: file.justification,
              file: file.path,
            },
          ];
    }),
  );
};

export const reviewedExceptions = (
  live: ReadonlyArray<LiveCompatibilityException>,
): ReadonlyArray<LiveCompatibilityException> => {
  const reviewed = live.filter((exception) => !isDraft(exception));
  const owners = new Map<string, string>();
  for (const exception of reviewed) {
    for (const location of exception.locations) {
      const key = exceptionLocationKey(exception, location);
      const owner = owners.get(key);
      if (owner !== undefined) {
        throw new SchemaCompatibilityInputError(
          `${owner} and ${exception.file} both approve ${exception.fingerprint} at ${location.surface} ${location.path}; keep it in one file so one justification applies.`,
        );
      }
      owners.set(key, exception.file);
    }
  }
  return reviewed;
};

export interface UnusedExceptionLocation extends CompatibilityLocation {
  readonly file: string;
  readonly fingerprint: string;
  readonly changeKind: string;
}

/**
 * Live reviewed locations that matched no finding. A location whose finding
 * was refused is a rejected review, not unused; a finding a store bump alone
 * accepted carries no justification and leaves its exception unused.
 */
export const unusedExceptionLocations = (
  reviewed: ReadonlyArray<LiveCompatibilityException>,
  findings: ReadonlyArray<SurfaceCompatibilityFinding>,
): ReadonlyArray<UnusedExceptionLocation> => {
  const matched = new Set(
    findings
      .filter(
        (finding) => (finding.accepted && finding.justification !== undefined) || needsException(finding),
      )
      .map((finding) => exceptionLocationKey(finding, finding)),
  );
  return reviewed.flatMap(({ file, fingerprint, changeKind, locations }) =>
    locations
      .filter((location) => !matched.has(exceptionLocationKey({ fingerprint, changeKind }, location)))
      .map(({ surface, path }) => ({ file, fingerprint, changeKind, surface, path })),
  );
};
