import { writeHostFile } from "@lando/data-mover/host-file";
import type { DataTransferResult } from "@lando/sdk/schema";
import { mapVerifiedStreamFailures } from "@lando/sdk/verified-stream";
import { Effect, Stream } from "effect";

import { type DumpCompression, compressDumpStream } from "./compression.ts";
import { dumpTransferError } from "./dump-transfer-error.ts";

export type ExportDestination =
  | { readonly _tag: "file"; readonly path: string }
  | { readonly _tag: "stdout"; readonly write: (chunk: Uint8Array) => Effect.Effect<void> };

/**
 * Streams an exported dump to its destination, compressing it on the way. `source` is not started until
 * a destination file can be written, and that file appears only once the whole dump is in it.
 */
export const publishDump = Effect.fn("Sql.publishDump")(function* <E, R>(input: {
  readonly source: Stream.Stream<Uint8Array, E, R>;
  readonly destination: ExportDestination;
  readonly compression: DumpCompression;
  readonly compressionLevel?: number;
}) {
  const { source, destination, compression, compressionLevel } = input;
  const body =
    compression === "none"
      ? source
      : compressDumpStream(
          source,
          compression,
          compressionLevel,
          destination._tag === "file" ? destination.path : undefined,
        );
  switch (destination._tag) {
    case "stdout": {
      let sizeBytes = 0;
      yield* Stream.runForEach(body, (chunk) =>
        Effect.suspend(() => {
          sizeBytes += chunk.byteLength;
          return destination.write(chunk);
        }),
      );
      return { accelerated: false, sizeBytes } satisfies DataTransferResult;
    }
    case "file": {
      // A dump can hold anything the database does, so a new one is only for its owner.
      const written = yield* Effect.scoped(writeHostFile({ path: destination.path, body, mode: 0o600 })).pipe(
        mapVerifiedStreamFailures((error) => dumpTransferError("persist", destination.path, error)),
      );
      return {
        accelerated: false,
        sizeBytes: written.sizeBytes,
        digest: written.sha256,
      } satisfies DataTransferResult;
    }
  }
});
