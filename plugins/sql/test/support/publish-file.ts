import type { Stream } from "effect";
import type { DumpCompression } from "../../src/compression.ts";
import { publishDump } from "../../src/dump-publication.ts";

/** Exports `source` to the host file `path`, as `db:export` does. */
export const publishFile = <E, R>(
  path: string,
  source: Stream.Stream<Uint8Array, E, R>,
  compression: DumpCompression = "none",
  compressionLevel?: number,
) =>
  publishDump({
    source,
    destination: { _tag: "file", path },
    compression,
    ...(compressionLevel === undefined ? {} : { compressionLevel }),
  });
