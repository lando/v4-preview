import { randomUUID } from "node:crypto";
import { chmod, mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";

import { DataTransferError, safeFileIoError } from "@lando/sdk/errors";
import {
  type VerifiedStreamError,
  type VerifiedStreamResult,
  mapVerifiedStreamFailures,
  persistVerifiedStream,
} from "@lando/sdk/verified-stream";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, type Scope, type Stream } from "effect";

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

export const stageVerifiedStream = Effect.fnUntraced(function* <E, R>(
  input: StageStreamInput<E, R>,
): Effect.fn.Return<StagedStream, E | VerifiedStreamError | DataTransferError, Scope.Scope | R> {
  const preparePrivateFile = async (path: string): Promise<void> => {
    await input.privateFileAccess.enforce(path);
    await input.privateFileAccess.verify(path);
  };
  const privacyFailure = (location: "directory" | "file", cause: unknown) =>
    new DataTransferError({
      operation: "stage",
      toEndpoint: "hostPath",
      message: `Failed to secure the transfer staging ${location}.`,
      cause,
      remediation: "Check owner-only access and ACL settings on the transfer staging directory, then retry.",
    });
  yield* Effect.tryPromise({
    try: async () => {
      await mkdir(input.transferStagingDir, { recursive: true, mode: 0o700 });
      await chmod(input.transferStagingDir, 0o700);
    },
    catch: (cause) => {
      const failure = safeFileIoError("stage", input.transferStagingDir, cause);
      return new DataTransferError({
        operation: "stage",
        toEndpoint: "hostPath",
        message: "Failed to secure the transfer staging directory.",
        cause: failure,
        remediation: failure.remediation,
      });
    },
  });
  yield* Effect.tryPromise({
    try: () => preparePrivateFile(input.transferStagingDir),
    catch: (cause) => privacyFailure("directory", cause),
  });
  const path = join(input.transferStagingDir, `.lando-stage-${input.prefix}-${randomUUID()}`);
  yield* Effect.addFinalizer(() => Effect.promise(() => unlink(path).catch(() => undefined)));
  let refusedFile: DataTransferError | undefined;
  const verified = yield* persistVerifiedStream({
    body: input.body,
    destinationPath: path,
    mode: 0o600,
    beforeWrite: async (file) => {
      try {
        await preparePrivateFile(file);
      } catch (cause) {
        refusedFile = privacyFailure("file", cause);
        throw cause;
      }
    },
    ...(input.expectedSha256 === undefined ? {} : { expectedSha256: input.expectedSha256 }),
    ...(input.expectedSizeBytes === undefined ? {} : { expectedSizeBytes: input.expectedSizeBytes }),
  }).pipe(mapVerifiedStreamFailures((error) => refusedFile ?? error));
  return { path, verified };
});
