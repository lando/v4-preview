import { chmod, mkdir, open } from "node:fs/promises";

import { DataTransferError, type FileIoError, errnoCode, safeFileIoError } from "@lando/sdk/errors";
import {
  VerifiedStreamError,
  type VerifiedStreamResult,
  mapVerifiedStreamFailures,
  persistVerifiedStream,
} from "@lando/sdk/verified-stream";
import { type PrivateFileAccess, PrivateFileAccessError } from "@lando/state-store/private-file-access";
import { applyFileAccess, readFileAccess } from "@lando/state-store/replaced-access";
import { Effect, type Scope, type Stream } from "effect";
import { claimStagePath } from "./stage-claims.ts";

export type StagedStream = {
  readonly path: string;
  readonly verified: VerifiedStreamResult;
};

export type StageStreamInput<E, R> = {
  readonly body: Stream.Stream<Uint8Array, E, R>;
  readonly transferStagingDir: string;
  readonly prefix: string;
  readonly privateFileAccess: PrivateFileAccess;
  readonly expectedSha256?: string;
  readonly expectedSizeBytes?: number;
};

const makePrivate = async (access: PrivateFileAccess, path: string): Promise<void> => {
  await access.enforce(path);
  await access.verify(path);
};

/** Write options that make a file owner-only before its first payload byte, Windows ACL included. */
export const ownerOnlyWrite = (access: PrivateFileAccess) => ({
  mode: 0o600,
  beforeWrite: (path: string): Promise<void> => makePrivate(access, path),
});

/** Write options that give a file the access of the one it replaces before its first payload byte. */
export const replacedAccessWrite = Effect.fnUntraced(function* (destination: string) {
  const replaced = yield* Effect.tryPromise({
    try: () => readFileAccess(destination),
    catch: (cause) =>
      new VerifiedStreamError({
        reason: "persist",
        message: "Failed to inspect the destination.",
        cause: safeFileIoError("persist", destination, cause),
      }),
  });
  if (replaced === undefined) return {};
  return {
    mode: 0o600,
    beforeWrite: async (path: string): Promise<void> => {
      const handle = await open(path, "r+");
      try {
        await applyFileAccess(handle, path, replaced);
      } finally {
        await handle.close();
      }
    },
  };
});

const stagingFailure = (location: "directory" | "file", cause: FileIoError, detail = "") =>
  new DataTransferError({
    operation: "stage",
    toEndpoint: "hostPath",
    message: `Failed to secure the transfer staging ${location}${detail}.`,
    cause,
    remediation: cause.remediation,
  });

/** An errno is the filesystem's own failure; without one, the access check could not prove the path private. */
const privacyFailure = (location: "directory" | "file", path: string, cause: unknown) => {
  if (errnoCode(cause) !== undefined) return stagingFailure(location, safeFileIoError("stage", path, cause));
  return stagingFailure(
    location,
    safeFileIoError("stage", path, cause, "not-private"),
    cause instanceof PrivateFileAccessError && cause.reason === "timeout"
      ? ": the owner-only access check timed out"
      : ": owner-only access could not be set or confirmed",
  );
};

/** Creates a staging directory, or tightens an existing one, so only this user can reach it. */
export const securePrivateStagingDirectory = Effect.fnUntraced(function* (
  access: PrivateFileAccess,
  path: string,
) {
  yield* Effect.tryPromise({
    try: async () => {
      await mkdir(path, { recursive: true, mode: 0o700 });
      await chmod(path, 0o700);
    },
    catch: (cause) => stagingFailure("directory", safeFileIoError("stage", path, cause)),
  });
  yield* Effect.tryPromise({
    try: () => makePrivate(access, path),
    catch: (cause) => privacyFailure("directory", path, cause),
  });
});

export const stageVerifiedStream = Effect.fnUntraced(function* <E, R>(
  input: StageStreamInput<E, R>,
): Effect.fn.Return<StagedStream, E | VerifiedStreamError | DataTransferError, Scope.Scope | R> {
  yield* securePrivateStagingDirectory(input.privateFileAccess, input.transferStagingDir);
  const path = yield* claimStagePath(input.transferStagingDir, input.prefix);
  let refusedFile: DataTransferError | undefined;
  const verified = yield* persistVerifiedStream({
    body: input.body,
    destinationPath: path,
    mode: 0o600,
    beforeWrite: async (file) => {
      try {
        await makePrivate(input.privateFileAccess, file);
      } catch (cause) {
        refusedFile = privacyFailure("file", file, cause);
        throw cause;
      }
    },
    ...(input.expectedSha256 === undefined ? {} : { expectedSha256: input.expectedSha256 }),
    ...(input.expectedSizeBytes === undefined ? {} : { expectedSizeBytes: input.expectedSizeBytes }),
  }).pipe(mapVerifiedStreamFailures((error) => refusedFile ?? error));
  return { path, verified };
});
