/**
 * `tarball` recipe source resolver.
 *
 * Downloads through SourceSession.acquireArchive (shared source cache, SHA-256
 * identity), then resolves recipe.yml at the archive root or a monorepo --path.
 *
 * Checksum policy:
 *   - `--checksum=<hash>` supplied → SHA-256 is REQUIRED; mismatch fails before extract.
 *   - no checksum → warn/confirm via onUnverified; decline aborts with checksum-unverified.
 */

import { mapFailures } from "@lando/sdk/command-result";
import { RecipeSourceError } from "@lando/sdk/errors";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import { type SourceSession, displaySource } from "@lando/source-acquisition";
import { Effect } from "effect";

import { interruptOnAbort } from "../cli/interrupt-on-abort";
import type { ResolvedRecipe } from "./source";
import { mapSourceAcquisitionError } from "./source-session";
import { normalizeRecipeSubpath, resolveRecipeManifest } from "./source-support";

export interface ResolveTarballRecipeSourceOptions {
  readonly url: string;
  readonly path?: string;
  readonly checksum?: string;
  readonly sources: SourceSession;
  /** Aborts in-flight acquisition when the caller is cancelled. */
  readonly signal?: AbortSignal;
  /** Emitted once with the computed SHA-256 when no `--checksum` was supplied. */
  readonly onWarn?: (warning: LandoCommandWarning) => void | Promise<void>;
  /**
   * Interactive confirmation for the unverified-checksum case. Returning false
   * aborts. Absent ⇒ warn-only (`--yes`/non-interactive).
   */
  readonly confirmUnverified?: (sha256: string) => Promise<boolean> | Effect.Effect<boolean, unknown>;
}

export interface ResolvedTarballRecipe extends ResolvedRecipe {
  readonly sha256: string;
}

const sourceError = (input: {
  readonly message: string;
  readonly source: string;
  readonly kind:
    | "download-failed"
    | "checksum-mismatch"
    | "checksum-unverified"
    | "extract-failed"
    | "subpath-invalid"
    | "subpath-missing"
    | "cache";
  readonly remediation: string;
}): RecipeSourceError =>
  new RecipeSourceError({
    ...input,
    message: displaySource(input.message),
    source: displaySource(input.source),
    remediation: displaySource(input.remediation),
  });

const resolveTarballRecipeSourceBody = Effect.fnUntraced(function* (
  options: ResolveTarballRecipeSourceOptions,
): Effect.fn.Return<ResolvedTarballRecipe, unknown> {
  const safeSubpath = yield* Effect.try({
    try: () =>
      normalizeRecipeSubpath(
        options.path,
        { label: "Tarball", container: "extracted archive", noun: "archive" },
        (input) => {
          throw sourceError(input);
        },
      ),
    catch: (cause) => cause,
  });
  const expectedChecksum = options.checksum?.trim().toLowerCase();
  if (
    expectedChecksum !== undefined &&
    expectedChecksum !== "" &&
    !/^[0-9a-f]{64}$/u.test(expectedChecksum)
  ) {
    return yield* Effect.fail(
      sourceError({
        message: `--checksum must be a 64-character hex SHA-256 digest: ${options.checksum}`,
        source: options.url,
        kind: "checksum-mismatch",
        remediation: "Pass --checksum=<sha256> as 64 lowercase hex characters.",
      }),
    );
  }

  let unverifiedFailure: unknown;
  const snapshot = yield* options.sources
    .acquireArchive(
      {
        url: options.url,
        ...(expectedChecksum === undefined || expectedChecksum === "" ? {} : { sha256: expectedChecksum }),
      },
      {
        onUnverified: Effect.fnUntraced(function* (sha256: string) {
          const source = displaySource(options.url);
          if (options.onWarn !== undefined) {
            const onWarn = options.onWarn;
            yield* Effect.tryPromise({
              try: async () => {
                await onWarn({
                  code: "LANDO_RECIPE_CHECKSUM_UNVERIFIED",
                  message: `No --checksum supplied for tarball recipe ${source}; downloaded SHA-256 is ${sha256}.`,
                  remediation: `Pass --checksum=${sha256} to verify the archive on future runs.`,
                  context: { source, sha256 },
                });
              },
              catch: (cause) => {
                unverifiedFailure = cause;
                return cause;
              },
            });
          }
          if (options.confirmUnverified !== undefined) {
            const confirmUnverified = options.confirmUnverified;
            const outcome = yield* Effect.try({
              try: () => confirmUnverified(sha256),
              catch: (cause) => {
                unverifiedFailure = cause;
                return cause;
              },
            });
            const confirmed = yield* (
              Effect.isEffect(outcome)
                ? outcome
                : Effect.tryPromise({ try: () => outcome, catch: (cause) => cause })
            ).pipe(
              Effect.tapError((cause) =>
                Effect.sync(() => {
                  unverifiedFailure = cause;
                }),
              ),
            );
            if (!confirmed) {
              const declined = sourceError({
                message: `Tarball recipe ${displaySource(options.url)} was not verified (no --checksum) and the prompt was declined.`,
                source: displaySource(options.url),
                kind: "checksum-unverified",
                remediation: "Re-run with --checksum=<sha256> to verify the archive, or accept the prompt.",
              });
              unverifiedFailure = declined;
              return yield* Effect.fail(declined);
            }
          }
        }),
      },
    )
    .pipe(
      mapFailures((error) =>
        unverifiedFailure !== undefined ? unverifiedFailure : mapSourceAcquisitionError(error, "archive"),
      ),
    );

  const sha256 = snapshot.pin.sha256;
  const publishedDir = snapshot.root;
  const { recipeRoot, manifestPath, manifestYaml } = yield* Effect.tryPromise({
    try: () =>
      resolveRecipeManifest({
        publishedDir,
        safeSubpath,
        sourceKind: "tarball",
        source: options.url,
        fail: (input) => {
          throw sourceError(input);
        },
      }),
    catch: (cause) => cause,
  });

  return {
    id: options.url,
    source: manifestPath,
    manifestYaml,
    root: recipeRoot,
    acquisitionRoot: publishedDir,
    sha256,
    transport: { kind: "archive", digest: sha256 },
  };
});

export const resolveTarballRecipeSourceEffect = (
  options: ResolveTarballRecipeSourceOptions,
): Effect.Effect<ResolvedTarballRecipe, unknown> =>
  interruptOnAbort(resolveTarballRecipeSourceBody(options), options.signal);

export const resolveTarballRecipeSource = (
  options: ResolveTarballRecipeSourceOptions,
): Promise<ResolvedTarballRecipe> => Effect.runPromise(resolveTarballRecipeSourceEffect(options));
