import type { Stats } from "node:fs";
import { lstat, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { ProviderInternalError } from "@lando/sdk/errors";
import { PathsService, StateStore, type StateStoreShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { withBuiltArtifactsLock } from "./build-artifact-lock.ts";
import { openArtifactBuildResults, removeArtifactBuildResults } from "./build-artifact-results.ts";
import { cleanupBuiltImages } from "./build-image-cleanup.ts";
import { warnBuildOutputCleanupFailure } from "./build-output-cleanup-warning.ts";
import type { BuildOwner } from "./build-owner.ts";
import { clearAppBuildResults, openAppBuildResults } from "./build-results.ts";
import {
  buildTranscriptError,
  isMissing,
  isWithinUserDataRoot,
  makeBuildTranscriptAppDir,
  makeBuildTranscriptPhaseDir,
} from "./build-transcript.ts";

export interface RemoveBuildTranscriptsInput {
  readonly userDataRoot: string;
  readonly owner: BuildOwner;
  /** Label only: it names the owner in a cleanup failure. */
  readonly providerId?: string;
}

export const removeAppBuildOutput = Effect.fnUntraced(function* (
  owner: BuildOwner,
  providerId: string,
  scopedProviderId: string | undefined,
  options: { readonly images: "release" | "remove" },
) {
  const stateStore = yield* StateStore;
  const paths = yield* PathsService;
  const cleanup = yield* withBuiltArtifactsLock(
    removeArtifactBuildResults(yield* openArtifactBuildResults(stateStore), owner, {
      ...options,
      ...(scopedProviderId === undefined ? {} : { providerId: scopedProviderId }),
    }),
  );
  yield* clearAppBuildResults(stateStore, owner);
  yield* removeBuildTranscripts({ owner, providerId, userDataRoot: paths.roots.userDataRoot });
  return yield* cleanupBuiltImages(cleanup);
});

interface SweepBuildTranscriptsInput extends RemoveBuildTranscriptsInput {
  readonly phase: "artifact" | "app";
  /** The index entries that phase uses; their transcript paths are the ones that stay. */
  readonly entries: ReadonlyArray<{
    readonly phase: string;
    readonly transcriptPath: string;
  }>;
}

export interface SweepAppBuildTranscriptsInput extends RemoveBuildTranscriptsInput {
  readonly phase: "artifact" | "app";
  readonly stateStore: StateStoreShape;
  readonly redact: (text: string) => string;
}

const isNotEmpty = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && (cause.code === "ENOTEMPTY" || cause.code === "EEXIST");

/**
 * Remove the app's whole build output directory. A symlink at that path is unlinked, never followed.
 * Best effort: a failure is reported once and never fails the caller.
 */
export const removeBuildTranscripts = (input: RemoveBuildTranscriptsInput): Effect.Effect<void> => {
  const providerId = input.providerId ?? "lando";
  const directory = makeBuildTranscriptAppDir(input);
  return Effect.tryPromise({
    try: async () => {
      let info: Stats;
      try {
        info = await lstat(directory);
      } catch (cause) {
        if (isMissing(cause)) return;
        throw cause;
      }
      if (info.isSymbolicLink() || !info.isDirectory()) {
        // Unlink only an entry whose parent is really inside the data root. The final component is
        // still removed as a link, never followed: a symlinked `builds/` must not reach outside.
        const canonicalParent = await realpath(dirname(directory));
        const canonicalUserDataRoot = await realpath(input.userDataRoot);
        if (!isWithinUserDataRoot(canonicalUserDataRoot, canonicalParent)) {
          throw buildTranscriptError(
            providerId,
            directory,
            "Build output directory escapes the user data root.",
            "remove",
          );
        }
        await rm(directory, { force: true });
        return;
      }
      const [canonicalDirectory, canonicalUserDataRoot] = await Promise.all([
        realpath(directory),
        realpath(input.userDataRoot),
      ]);
      if (!isWithinUserDataRoot(canonicalUserDataRoot, canonicalDirectory)) {
        throw buildTranscriptError(
          providerId,
          directory,
          "Build output directory escapes the user data root.",
          "remove",
        );
      }
      await rm(directory, { recursive: true, force: true });
    },
    catch: (cause) =>
      cause instanceof ProviderInternalError
        ? cause
        : buildTranscriptError(providerId, directory, cause, "remove"),
  }).pipe(
    Effect.catch((failure) =>
      warnBuildOutputCleanupFailure({
        providerId,
        kind: "remove",
        path: directory,
        message: failure.message,
      }),
    ),
  );
};

/** Remove a directory the sweep emptied; a non-empty or already-gone directory is the normal case. */
const removeEmptyDirectory = (directory: string): Promise<void> =>
  rmdir(directory).catch((cause) => {
    if (!isMissing(cause) && !isNotEmpty(cause)) throw cause;
  });

/**
 * Remove `*.log` files a phase's index no longer references, then the service directories it left
 * empty. Symlinks are skipped.
 */
const sweepBuildTranscripts = Effect.fnUntraced(function* (input: SweepBuildTranscriptsInput) {
  const providerId = input.providerId ?? "lando";
  const phaseDir = makeBuildTranscriptPhaseDir(input);
  yield* Effect.tryPromise({
    try: async () => {
      let phaseInfo: Stats;
      try {
        phaseInfo = await lstat(phaseDir);
      } catch (cause) {
        if (isMissing(cause)) return;
        throw cause;
      }
      // Only a real directory: a symlinked phase directory is skipped, never followed.
      if (!phaseInfo.isDirectory()) return;
      const [canonicalPhase, canonicalUserDataRoot] = await Promise.all([
        realpath(phaseDir),
        realpath(input.userDataRoot),
      ]);
      if (!isWithinUserDataRoot(canonicalUserDataRoot, canonicalPhase)) {
        throw buildTranscriptError(
          providerId,
          phaseDir,
          "Build output directory escapes the user data root.",
          "remove",
        );
      }
      // Identify a transcript by its place inside this phase directory (service dir + file name), not
      // by absolute path: the user data root can be spelled differently between runs.
      const referenced = new Set(
        input.entries
          .filter((entry) => entry.phase === input.phase)
          .map(
            (entry) => `${basename(dirname(entry.transcriptPath))}\u0000${basename(entry.transcriptPath)}`,
          ),
      );
      // List and remove through the checked real path, so a link swapped in after the check is not
      // followed out of the data root.
      const serviceDirs = await readdir(canonicalPhase, { withFileTypes: true });
      for (const serviceDir of serviceDirs) {
        if (!serviceDir.isDirectory()) continue;
        const directory = join(canonicalPhase, serviceDir.name);
        if ((await realpath(directory)) !== directory) continue;
        const files = await readdir(directory, { withFileTypes: true });
        for (const file of files) {
          if (!file.isFile() || !file.name.endsWith(".log")) continue;
          const transcript = join(directory, file.name);
          if (referenced.has(`${serviceDir.name}\u0000${file.name}`)) continue;
          await rm(transcript, { force: true });
        }
        await removeEmptyDirectory(directory);
      }
      await removeEmptyDirectory(canonicalPhase);
    },
    catch: (cause) =>
      cause instanceof ProviderInternalError
        ? cause
        : buildTranscriptError(providerId, phaseDir, cause, "remove"),
  });
});

/**
 * Sweep the phase directory an index this app owns uses. Best effort: never fails the build, and a
 * sweep never runs without its index, because an unread index would make every referenced
 * transcript look unreferenced.
 */
export const sweepAppBuildTranscripts = Effect.fnUntraced(function* (
  input: SweepAppBuildTranscriptsInput,
): Effect.fn.Return<void> {
  const providerId = input.providerId ?? "lando";
  // Another owner's reused record keeps pointing at this owner's artifact transcript, so every
  // owner's records count as references here.
  const records = Effect.fnUntraced(function* () {
    if (input.phase === "artifact") {
      const bucket = yield* openArtifactBuildResults(input.stateStore);
      return (yield* bucket.get)?.results ?? [];
    }
    const bucket = yield* openAppBuildResults(input.stateStore, input.owner);
    return (yield* bucket.get) ?? [];
  });
  const entries: SweepBuildTranscriptsInput["entries"] | undefined = yield* records().pipe(
    Effect.catch((failure) =>
      warnBuildOutputCleanupFailure({
        providerId,
        kind: "index",
        owner: String(input.owner.key),
        phase: input.phase,
        message: failure.message ?? "Build output records could not be read.",
        redact: input.redact,
      }).pipe(Effect.as(undefined)),
    ),
  );
  if (entries === undefined) return;
  yield* sweepBuildTranscripts({ ...input, entries }).pipe(
    Effect.catch((failure) =>
      warnBuildOutputCleanupFailure({
        providerId,
        kind: "sweep",
        path: makeBuildTranscriptPhaseDir(input),
        message: failure.message,
        redact: input.redact,
      }),
    ),
  );
});
