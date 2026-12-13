/**
 * `git` recipe source resolver.
 *
 * Acquires a git tree through SourceSession (pinned commit under the shared
 * source cache), then resolves recipe.yml at the tree root or a monorepo --path.
 */

import { isAbsolute } from "node:path";
import { RecipeSourceError } from "@lando/sdk/errors";
import { COMMAND_WARNING_CODES, type LandoCommandWarning } from "@lando/sdk/schema";
import { type SourceSession, displaySource } from "@lando/source-acquisition";
import {
  isGitSource,
  isLiteralGitRef,
  isSafeGitRepository,
  parseGitLocator,
  splitSourceRef,
} from "@lando/source-acquisition/locator";

import type { ResolvedRecipe } from "./source";
import { runSourceSession } from "./source-session";
import { normalizeRecipeSubpath, resolveRecipeManifest } from "./source-support";

export interface ResolveGitRecipeSourceOptions {
  readonly url: string;
  readonly ref?: string;
  readonly onWarn?: (warning: LandoCommandWarning) => void | Promise<void>;
  readonly path?: string;
  readonly sources: SourceSession;
  /** Aborts in-flight acquisition when the caller is cancelled. */
  readonly signal?: AbortSignal;
}

export interface ResolvedGitRecipe extends ResolvedRecipe {
  readonly commitSha: string;
}

export const isGitRecipeRef = (input: string): boolean =>
  isGitSource(input) || parseGitLocator(input) !== undefined;

export const parseGitRecipeLocator = (
  input: string,
): Pick<ResolveGitRecipeSourceOptions, "url" | "ref" | "path"> => {
  // Only --source=git explicitly selects Git for an absolute directory.
  if (isAbsolute(input)) {
    const { value, ref } = splitSourceRef(input);
    if (isSafeGitRepository(value) && (ref === undefined || isLiteralGitRef(ref)))
      return { url: value, ...(ref === undefined ? {} : { ref }) };
  }
  const locator = parseGitLocator(input);
  if (locator === undefined)
    throw new RecipeSourceError({
      message: "Invalid Git recipe source.",
      source: "git",
      kind: "clone-failed",
      remediation:
        "Use owner/repo[/path][@ref] or a Git URL without credentials, followed by an optional @ref and #path. Choose a literal tag, branch, or full commit SHA.",
    });
  const { subdir, ...coordinates } = locator;
  return { ...coordinates, ...(subdir === undefined ? {} : { path: subdir }) };
};

const sourceError = (input: {
  readonly message: string;
  readonly source: string;
  readonly kind: "clone-failed" | "auth" | "subpath-missing" | "subpath-invalid" | "cache";
  readonly remediation: string;
}): RecipeSourceError =>
  new RecipeSourceError({
    ...input,
    message: displaySource(input.message),
    source: displaySource(input.source),
    remediation: displaySource(input.remediation),
  });

export const resolveGitRecipeSource = async (
  options: ResolveGitRecipeSourceOptions,
): Promise<ResolvedGitRecipe> => {
  if (options.ref !== undefined && !isLiteralGitRef(options.ref)) {
    throw sourceError({
      message: `Invalid git recipe ref: ${options.ref}`,
      source: options.url,
      kind: "clone-failed",
      remediation: "Choose a literal tag, branch, or full commit SHA.",
    });
  }
  const safeSubpath = normalizeRecipeSubpath(
    options.path,
    { label: "Git", container: "cloned repository", noun: "repository" },
    (input) => {
      throw sourceError(input);
    },
  );

  const snapshot = await runSourceSession(
    options.sources.acquireGit(
      {
        url: options.url,
        ...(options.ref === undefined ? {} : { ref: options.ref }),
      },
      {
        ...(options.onWarn === undefined
          ? {}
          : {
              onStaleFallback: (commit: string) => {
                const source = displaySource(options.url);
                const ref = options.ref ?? "HEAD";
                return options.onWarn?.({
                  code: "LANDO_RECIPE_SOURCE_STALE",
                  message: `Could not refresh git recipe ${source}@${ref}; using cached commit ${commit}.`,
                  remediation: COMMAND_WARNING_CODES.LANDO_RECIPE_SOURCE_STALE.remediation,
                  context: { source, ref, commit },
                });
              },
            }),
      },
    ),
    "git",
    options.signal,
  );

  const commitSha = snapshot.pin.commit;

  const publishedDir = snapshot.root;
  const { recipeRoot, manifestPath, manifestYaml } = await resolveRecipeManifest({
    publishedDir,
    safeSubpath,
    sourceKind: "git",
    source: options.url,
    fail: (input) => {
      throw sourceError(input);
    },
  });

  return {
    id: options.url,
    source: manifestPath,
    manifestYaml,
    root: recipeRoot,
    acquisitionRoot: publishedDir,
    commitSha,
    transport: { kind: "git", commit: commitSha },
  };
};
