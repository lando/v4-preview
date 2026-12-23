import type { BigIntStats } from "node:fs";
import { type FileHandle, open, stat } from "node:fs/promises";
import { DataTransferError, safeFileIoError } from "@lando/sdk/errors";
import { Cause, Effect, type Scope, Stream } from "effect";
import { refuseDelivery } from "./single-delivery.ts";
import type { StagedStream } from "./staged-stream.ts";

/** A finished stage and the file its digest describes. */
export type SealedStage = StagedStream & { readonly identity: string };

const CHUNK_BYTES = 256 * 1024;

const stageFailure = (path: string) => (cause: unknown) => {
  const failure = safeFileIoError("stage", path, cause);
  return new DataTransferError({
    operation: "stage",
    message: "The prepared transfer payload is no longer readable.",
    cause: failure,
    remediation: failure.remediation,
  });
};

const identityOf = ({ dev, ino, size, mtimeNs }: BigIntStats): string => `${dev}:${ino}:${size}:${mtimeNs}`;

/** Records which file the stage is, right after it was written. */
export const sealStage = (staged: StagedStream): Effect.Effect<SealedStage, DataTransferError> =>
  Effect.tryPromise({
    try: async () => ({ ...staged, identity: identityOf(await stat(staged.path, { bigint: true })) }),
    catch: stageFailure(staged.path),
  });

const refuseChanged = refuseDelivery("The prepared transfer payload changed after it was verified.");

/** Refuses the path unless the sealed file still stands there. */
export const requireSealedPath = Effect.fnUntraced(function* (staged: SealedStage) {
  const { identity } = yield* sealStage(staged);
  if (identity !== staged.identity) return yield* Effect.fail(refuseChanged);
});

const readSealed = (file: FileHandle, staged: SealedStage): Stream.Stream<Uint8Array, DataTransferError> =>
  Stream.suspend(() => {
    const { sizeBytes } = staged.verified;
    let position = 0;
    return Stream.fromEffectRepeat(
      Effect.suspend((): Effect.Effect<Uint8Array, DataTransferError | Cause.Done> => {
        if (position >= sizeBytes) return Cause.done();
        const chunk = new Uint8Array(Math.min(CHUNK_BYTES, sizeBytes - position));
        return Effect.tryPromise({
          try: () => file.read(chunk, 0, chunk.length, position),
          catch: stageFailure(staged.path),
        }).pipe(
          Effect.flatMap(({ bytesRead }) => {
            if (bytesRead === 0) return Effect.fail(refuseChanged);
            position += bytesRead;
            return Effect.succeed(chunk.subarray(0, bytesRead));
          }),
        );
      }),
    );
  });

/**
 * Opens the stage and checks that the open file is the sealed one. The stream reads from that
 * descriptor, so nothing that later happens to the path can change the payload.
 */
export const openSealedStage = Effect.fnUntraced(function* (
  staged: SealedStage,
): Effect.fn.Return<Stream.Stream<Uint8Array, DataTransferError>, DataTransferError, Scope.Scope> {
  const file = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => open(staged.path, "r"), catch: stageFailure(staged.path) }),
    (handle) => Effect.promise(() => handle.close().catch(() => undefined)),
  );
  const opened = yield* Effect.tryPromise({
    try: () => file.stat({ bigint: true }),
    catch: stageFailure(staged.path),
  });
  if (identityOf(opened) !== staged.identity) return yield* Effect.fail(refuseChanged);
  return readSealed(file, staged);
});
