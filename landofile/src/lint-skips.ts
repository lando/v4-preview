import { LandofileIncludeError, LandofileLoadOutsideRootError } from "@lando/sdk/errors";
import {
  CONFIG_LINT_UNAVAILABLE_SKIP_LIMIT,
  type ConfigLintSkip,
  type ConfigLintViolation,
  LandofileLayer,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { Schema } from "effect";
import { userIncludeTarget } from "./include-local.ts";
import { classify } from "./include-source.ts";
import type { LoadUnavailableSite } from "./lint-diagnostic.ts";
import { loadFailureViolation } from "./lint-load-failure.ts";
import type { RecordedLoadFailure } from "./load-failures.ts";
import { unavailableEntryPath } from "./validation-path.ts";

/**
 * Why a candidate lint could not read a file the Landofile names: the include cache lacks an include
 * and the lint never fetches, a `user:` include is outside the candidate, or a `load()` the host's
 * policy permits reads outside it. Undefined for any other failure.
 */
export const candidateUnavailableInclude = (
  error: { readonly _tag: string },
  /** What this lint's own load refused as outside its candidate (`LoadFailureRecorder.refusedReads`). */
  refusedReads: ReadonlySet<string>,
):
  | { readonly key: string; readonly source?: ConfigLintSkip["source"]; readonly message: string }
  | undefined => {
  if (error instanceof LandofileLoadOutsideRootError) {
    if (error.resolvedPath === undefined || !refusedReads.has(error.resolvedPath)) return undefined;
    return {
      key: refusedPathKey(error.resolvedPath),
      ...(error.layer === undefined || error.path === undefined
        ? {}
        : { source: { file: error.sourcePath, layer: error.layer, path: error.path } }),
      message: `Load path ${error.authoredPath} is outside the candidate and was not read, so checks that need its content did not run.`,
    };
  }
  if (!(error instanceof LandofileIncludeError)) return undefined;
  const source =
    error.file === undefined || error.layer === undefined || error.path === undefined
      ? undefined
      : { file: error.file, layer: error.layer, path: error.path };
  const located = {
    key: `include:${JSON.stringify([error.source, source ?? null])}`,
    ...(source === undefined ? {} : { source }),
  };
  if (error.kind === "offline-miss")
    return {
      ...located,
      message: `Include ${error.source} is not in the include cache and was not fetched, so checks that need its content did not run.`,
    };
  const userTarget =
    error.kind === "outside-root" && classify(error.source) === "user"
      ? userTargetOf(error.source)
      : undefined;
  if (userTarget !== undefined && refusedReads.has(userTarget))
    return {
      // One profile is one omission, whichever fragment names it.
      key: userTarget,
      ...(source === undefined ? {} : { source }),
      message: `Include ${error.source} is outside the candidate and was not read, so checks that need its content did not run.`,
    };
  return undefined;
};

const userTargetOf = (source: string): string | undefined => {
  try {
    return userIncludeTarget(source);
  } catch {
    return undefined;
  }
};

/** A root entry keeps its path as the skip path; a nested one has only its authored source. */
export const unavailableIncludeFact = (
  { key, source, message }: NonNullable<ReturnType<typeof candidateUnavailableInclude>>,
  rootFile: string,
): UnavailableSkipFact => ({
  key,
  skip: {
    stage: "effective",
    reason: "unavailable",
    ...(source !== undefined && source.file === rootFile ? { path: source.path } : {}),
    ...(source === undefined ? {} : { source }),
    message,
  },
});

/**
 * One unchecked entry, before any bound. `key` names what was not checked, so entries that miss
 * the same thing, such as two services naming one outside file, are reported once.
 */
export interface UnavailableSkipFact {
  readonly key: string;
  readonly skip: ConfigLintSkip;
}

/** The key of a file that was not read: every entry that needed it is one omission. */
export const refusedPathKey = (path: string): string => `file:${path}`;

const boundedSkips = (skips: readonly ConfigLintSkip[], limit: number): readonly ConfigLintSkip[] => {
  if (skips.length <= limit) return skips;
  const visible = limit - 1;
  return [
    ...skips.slice(0, visible),
    {
      stage: skips[visible]?.stage ?? "resolve",
      reason: "unavailable",
      message: `${skips.length - visible} more entries were unavailable.`,
    },
  ];
};

export const blockedLoadSkip = ({
  failure,
  recorded,
  context,
}: {
  readonly failure: Parameters<typeof loadFailureViolation>[0];
  readonly recorded: RecordedLoadFailure | undefined;
  readonly context: Parameters<typeof loadFailureViolation>[1];
}): ConfigLintSkip => {
  const error = recorded?.error ?? failure;
  const location: ConfigLintViolation["source"] =
    (recorded?.kind === "local" || recorded?.kind === "missing-content" ? recorded.source : undefined) ??
    (error._tag === "LandofileValidationError" ? error.issues[0]?.source : undefined) ??
    loadFailureViolation(error, context).source;
  const source =
    location !== undefined && "file" in location && Schema.is(LandofileLayer)(location.layer)
      ? { file: location.file, layer: location.layer, path: location.path }
      : undefined;
  if (recorded === undefined) {
    return {
      stage: "resolve",
      reason: "earlier-errors",
      ...(source === undefined ? {} : { source }),
      message: "Resolve checks and final planning did not run because no effective Landofile was available.",
    };
  }
  const cause =
    source === undefined
      ? error._tag
      : `${source.file}${source.path.length === 0 ? "" : ` [${formatValidationIssuePath(source.path)}]`}`;
  return {
    stage: "effective",
    reason: "load-failure",
    ...(source === undefined ? {} : { source }),
    message: `Full effective validation, service resolution, and final planning did not run because loading failed at ${cause}.`,
  };
};

/**
 * Facts for unavailable entries. A site whose failure names a file this lint refused is keyed by
 * that file, so every entry that needed it is one omission; any other site by its entry.
 */
export const unavailableEntryFacts = (
  unavailable: readonly {
    readonly path: LoadUnavailableSite["path"];
    readonly source?: ConfigLintSkip["source"];
    readonly failure?: { readonly _tag: string };
  }[],
  /** Files this lint refused to read; an entry is keyed by one only when its failure names it. */
  refusedFiles: ReadonlySet<string> = new Set(),
): readonly UnavailableSkipFact[] =>
  unavailable.map((site) => {
    const path = unavailableEntryPath(site.path);
    const named =
      site.failure instanceof LandofileLoadOutsideRootError ? site.failure.resolvedPath : undefined;
    const file = named !== undefined && refusedFiles.has(named) ? named : undefined;
    return {
      key: file === undefined ? `entry:${JSON.stringify(path)}` : refusedPathKey(file),
      skip: {
        stage: "resolve",
        reason: "unavailable",
        path,
        ...(site.source === undefined ? {} : { source: site.source }),
        message: "Effective or resolve checks that depend on this entry could not run.",
      },
    };
  });

/** Bound only after merging all facts so the overflow count includes omissions from every stage. */
export const renderSkips = (
  facts: readonly UnavailableSkipFact[],
  trailing: readonly ConfigLintSkip[],
): readonly ConfigLintSkip[] | undefined => {
  const merged = new Map<string, ConfigLintSkip>();
  for (const { key, skip } of facts) if (!merged.has(key)) merged.set(key, skip);
  const skipped = [
    // The schema allows one stage summary past the entry limit; more summaries shrink the entries.
    ...boundedSkips(
      [...merged.values()],
      Math.min(CONFIG_LINT_UNAVAILABLE_SKIP_LIMIT, CONFIG_LINT_UNAVAILABLE_SKIP_LIMIT + 1 - trailing.length),
    ),
    ...trailing,
  ];
  return skipped.length === 0 ? undefined : skipped;
};
