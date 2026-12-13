import { LANDOFILE_NAME } from "@lando/landofile/discovery";
import { type LandofileProvenance, versionConstraintsFor } from "@lando/landofile/provenance";
import {
  type VersionConstraintEntry,
  evaluateVersionConstraints,
  isVersionConstraintSkipped,
} from "@lando/landofile/version-constraint";
import { LandofileParseError, LandofileVersionConstraintError } from "@lando/sdk/errors";
import type { LandoCommandWarning, LandofileShape } from "@lando/sdk/schema";
import { Effect } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { CORE_VERSION } from "../version.ts";

export interface LandoVersionConstraintOptions {
  readonly runningVersion?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly sourcePath?: string;
}

const RANGE_SYNTAX_REMEDIATION = 'Use a valid semver range such as ">=4.1 <5", "^4.0.0", or "~4.1".';
const VERSION_CONSTRAINT_REMEDIATION =
  "Run `lando update` to move to a satisfying Lando version, or edit the `lando:` constraint in your Landofile.";

const warnConstraintSkipped = (unsatisfied: ReadonlyArray<VersionConstraintEntry>, runningVersion: string) =>
  publishCommandWarnings(
    unsatisfied.map(
      (entry): LandoCommandWarning => ({
        code: "LANDO_VERSION_CONSTRAINT_SKIPPED",
        message: `Skipping unsatisfied Lando version constraint "${entry.range}" from ${entry.source} (running ${runningVersion}); LANDO_SKIP_VERSION_CONSTRAINT is set.`,
        remediation: VERSION_CONSTRAINT_REMEDIATION,
        context: {
          range: entry.range,
          source: entry.source,
          layer: entry.layer,
          order: String(entry.order),
          runningVersion,
        },
      }),
    ),
  );

export const assertLandoVersionConstraint = (
  landofile: LandofileShape,
  provenance: LandofileProvenance | undefined,
  options?: LandoVersionConstraintOptions,
): Effect.Effect<void, LandofileParseError | LandofileVersionConstraintError> => {
  const constraints = versionConstraintsFor(provenance, landofile, options?.sourcePath ?? LANDOFILE_NAME);
  if (constraints.length === 0) return Effect.void;

  const runningVersion = options?.runningVersion ?? CORE_VERSION;
  const env = options?.env ?? process.env;
  const { invalid, unsatisfied } = evaluateVersionConstraints(constraints, runningVersion);
  const bad = invalid[0];
  if (bad !== undefined) {
    return Effect.fail(
      new LandofileParseError({
        message: `Landofile "lando:" is not a valid semver range: "${bad.range}". ${RANGE_SYNTAX_REMEDIATION}`,
        filePath: bad.source,
        line: undefined,
        column: undefined,
        remediation: `Edit the lando: field in ${bad.source}: ${RANGE_SYNTAX_REMEDIATION}`,
      }),
    );
  }
  if (unsatisfied.length === 0) return Effect.void;
  if (isVersionConstraintSkipped(env)) return warnConstraintSkipped(unsatisfied, runningVersion);

  return Effect.fail(
    new LandofileVersionConstraintError({
      message: `The running Lando version ${runningVersion} does not satisfy the Landofile \`lando:\` constraint ${unsatisfied
        .map(
          (entry: VersionConstraintEntry) =>
            `"${entry.range}" (${entry.source}; ${entry.layer} layer, order ${entry.order})`,
        )
        .join(", ")}.`,
      constraints: unsatisfied,
      runningVersion,
      remediation: VERSION_CONSTRAINT_REMEDIATION,
    }),
  );
};
