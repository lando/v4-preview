import {
  type ComposeKeyRejectedError,
  LandofileLoadError,
  type LandofileLoadFailure,
  type NotImplementedError,
} from "@lando/sdk/errors";
import type { ValidationIssueSource } from "@lando/sdk/schema";
import { Effect } from "effect";
import { pathsOverlap } from "./validation-path.ts";

export interface DeferredLoadRefusal {
  readonly error: NotImplementedError;
  readonly source: ValidationIssueSource;
}

export interface LoadFailureRecorder {
  diagnostic: boolean;
  readonly entries: RecordedLoadFailure[];
  readonly effectiveChecks: Effect.Effect<unknown, ComposeKeyRejectedError | NotImplementedError>[];
  readonly deferredRefusals: DeferredLoadRefusal[];
  readonly failures: LandofileLoadFailure[];
  /** Count rejected contributions even when their findings were already recorded. */
  readonly failureAttempts: number;
  readonly blocked: ValidationIssueSource[];
  readonly prerequisites: Set<string>;
  recipeAvailable: boolean;
  readonly record: (error: LandofileLoadFailure, site?: LoadFailureSite) => void;
  readonly recordAssignments: <Finding extends { readonly id: string }>(
    findings: readonly Finding[],
    publish: (first: Finding, fresh: readonly Finding[]) => void,
  ) => void;
  readonly deferRefusal: (error: NotImplementedError, source: ValidationIssueSource) => void;
  /**
   * What this load refused because it lies outside the candidate it reads: resolved paths of
   * `load()` reads the host's policy permits, and normalized `user:` include targets. A failure
   * for one of these is unchecked, not wrong.
   */
  readonly refusedReads: Set<string>;
}

type LoadFailureSite =
  | { readonly kind: "unpositioned" }
  | { readonly kind: "missing-content"; readonly source?: ValidationIssueSource }
  | {
      readonly kind: "local";
      readonly source: ValidationIssueSource;
      readonly assignment?: true;
      readonly block?: false;
    };

export type RecordedLoadFailure = LoadFailureSite & { readonly error: LandofileLoadFailure };

export const loadExpressionFailureKind = (path: ValidationIssueSource["path"]) =>
  // A Compose fragment's own `include:` paths resolve before they become `includes` entries.
  path[0] === "includes" || path[0] === "include" ? "missing-content" : "local";

export const createLoadFailureRecorder = (): LoadFailureRecorder => {
  const failures: LandofileLoadFailure[] = [];
  const entries: RecordedLoadFailure[] = [];
  const blocked: ValidationIssueSource[] = [];
  const effectiveChecks: LoadFailureRecorder["effectiveChecks"] = [];
  const deferredRefusals: DeferredLoadRefusal[] = [];
  const reportedAssignments = new Set<string>();
  let failureAttempts = 0;
  return {
    diagnostic: false,
    entries,
    effectiveChecks,
    deferredRefusals,
    failures,
    get failureAttempts() {
      return failureAttempts;
    },
    blocked,
    prerequisites: new Set(),
    refusedReads: new Set(),
    recipeAvailable: true,
    deferRefusal: (error, source) => {
      deferredRefusals.push({ error, source });
      effectiveChecks.push(Effect.fail(error));
    },
    record: (error, site = { kind: "unpositioned" }) => {
      failureAttempts++;
      failures.push(error);
      entries.push({ ...site, error });
      if (site.kind === "unpositioned" || (site.kind === "local" && site.block === false)) return;
      if (site.source !== undefined) blocked.push(site.source);
    },
    recordAssignments: (findings, publish) => {
      const fresh = findings.filter(({ id }) => {
        if (reportedAssignments.has(id)) return false;
        reportedAssignments.add(id);
        return true;
      });
      const first = fresh[0];
      if (first !== undefined) publish(first, fresh);
      else if (findings.length > 0) failureAttempts++;
    },
  };
};

export const loadPathBlocked = (
  recorder: LoadFailureRecorder | undefined,
  source: ValidationIssueSource,
): boolean => {
  if (recorder === undefined) return false;
  return recorder.blocked.some(
    (blocked) =>
      "file" in source &&
      "file" in blocked &&
      source.file === blocked.file &&
      source.layer === blocked.layer &&
      pathsOverlap(source.path, blocked.path),
  );
};

export const finishLoadStage = (file: string, { entries }: Pick<LoadFailureRecorder, "entries">) => {
  // Report authored assignment failures before acquisition errors, even though only
  // the final composition can tell which of those authored entries survive.
  const assignments: LandofileLoadFailure[] = [];
  const remaining: LandofileLoadFailure[] = [];
  for (const entry of entries)
    (entry.kind === "local" && entry.assignment ? assignments : remaining).push(entry.error);
  const failures = [...assignments, ...remaining];
  const [first, ...rest] = failures;
  if (first === undefined) return Effect.void;
  if (rest.length === 0) return Effect.fail(first);
  return Effect.fail(
    new LandofileLoadError({
      file,
      failures: [first, ...rest],
      message: `Landofile loading failed with ${failures.length} problems.`,
      remediation: "Fix each listed failure, then rerun the command.",
    }),
  );
};
