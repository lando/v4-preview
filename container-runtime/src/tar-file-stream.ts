import { Effect, Stream } from "effect";
import { TAR_BLOCK_SIZE, padToBlock } from "./tar.ts";
import { fieldText, hasValidHeaderChecksum, parseNumeric, parsePaxRecords } from "./tar-header.ts";

const MAX_METADATA_BYTES = 1024 * 1024;

type Member =
  | { readonly kind: "file" | "global"; remaining: number }
  | { readonly kind: "x" | "L"; remaining: number; readonly bytes: Uint8Array };

/**
 * `not-a-file`: the archive says that its path holds something other than a regular file, or nothing.
 * `damaged`: the archive is incomplete or malformed, so it says nothing about the path.
 */
export type TarFileFault = "not-a-file" | "damaged";

class NotAFile extends RangeError {}

/** Stream one regular file, then verify the padding and archive end before reporting success. */
export const extractFirstTarFile = <E, R, E2>(
  source: Stream.Stream<Uint8Array, E, R>,
  extractionError: (cause: RangeError, fault: TarFileFault) => E2,
): Stream.Stream<Uint8Array, E | E2, R> =>
  Stream.suspend(() => {
    const header = new Uint8Array(TAR_BLOCK_SIZE);
    let headerBytes = 0;
    let member: Member | undefined;
    let padding = 0;
    let endBlocks = 0;
    let seenFile = false;
    let paxPath: string | undefined;
    let paxSize: number | undefined;
    let longName: string | undefined;

    const readHeader = (): Member => {
      if (!hasValidHeaderChecksum(header)) throw new RangeError("Invalid tar header checksum.");
      const type = String.fromCharCode(header[156] ?? 0);
      const regular = type === "0" || type === "\0";
      const size = (regular ? paxSize : undefined) ?? parseNumeric(header.subarray(124, 136));
      if (!Number.isSafeInteger(size) || size < 0) throw new RangeError("Invalid tar member size.");
      padding = padToBlock(size);
      if (type === "g") return { kind: "global", remaining: size };
      if (seenFile) throw new RangeError("Tar archive contains a member after the copied file.");
      if (type === "x" || type === "L") {
        if (size > MAX_METADATA_BYTES) throw new RangeError("Tar metadata entry is too large.");
        return { kind: type, remaining: size, bytes: new Uint8Array(size) };
      }
      if (!regular) throw new NotAFile("Tar archive member is not a regular file.");
      const name = paxPath ?? longName ?? fieldText(header, 0, 100);
      if (name.length === 0 || name.includes("\0"))
        throw new RangeError("Tar archive member has no valid name.");
      // A legacy NUL type flag with a trailing slash is also used for directories.
      if (name.endsWith("/")) throw new NotAFile("Tar archive member does not name a regular file.");
      seenFile = true;
      return { kind: "file", remaining: size };
    };

    const content = source.pipe(
      Stream.mapEffect((chunk) =>
        Effect.try({
          try: () => {
            let output: Uint8Array | undefined;
            let offset = 0;
            while (offset < chunk.byteLength || member?.remaining === 0) {
              if (member !== undefined) {
                const count = Math.min(member.remaining, chunk.byteLength - offset);
                const bytes = chunk.subarray(offset, offset + count);
                switch (member.kind) {
                  case "file":
                    if (count > 0) output = bytes;
                    break;
                  case "global":
                    break;
                  case "x":
                  case "L":
                    member.bytes.set(bytes, member.bytes.byteLength - member.remaining);
                    break;
                  default:
                    return member satisfies never;
                }
                offset += count;
                member.remaining -= count;
                if (member.remaining > 0) break;
                if (member.kind === "L") {
                  longName = fieldText(member.bytes, 0, member.bytes.byteLength);
                } else if (member.kind === "x") {
                  const parsed = parsePaxRecords(member.bytes, (key, value) => {
                    if (key === "path") paxPath = value || undefined;
                    if (key === "size") {
                      paxSize = value === "" ? undefined : /^\d+$/u.test(value) ? Number(value) : Number.NaN;
                    }
                  });
                  if (!parsed) throw new RangeError("Malformed tar PAX header.");
                }
                member = undefined;
                continue;
              }
              if (padding > 0) {
                const count = Math.min(padding, chunk.byteLength - offset);
                padding -= count;
                offset += count;
                continue;
              }
              if (endBlocks === 2) {
                if (chunk.subarray(offset).some((byte) => byte !== 0)) {
                  throw new RangeError("Unexpected data after the tar archive terminator.");
                }
                break;
              }
              const count = Math.min(TAR_BLOCK_SIZE - headerBytes, chunk.byteLength - offset);
              header.set(chunk.subarray(offset, offset + count), headerBytes);
              headerBytes += count;
              offset += count;
              if (headerBytes < TAR_BLOCK_SIZE) break;
              headerBytes = 0;
              if (header.every((byte) => byte === 0)) endBlocks += 1;
              else if (endBlocks !== 0) throw new RangeError("Incomplete tar archive terminator.");
              else member = readHeader();
            }
            return output;
          },
          catch: (cause) => {
            if (cause instanceof NotAFile) return extractionError(cause, "not-a-file");
            if (cause instanceof RangeError) return extractionError(cause, "damaged");
            throw cause;
          },
        }),
      ),
      Stream.filter((chunk) => chunk !== undefined),
    );
    return Stream.concat(
      content,
      Stream.fromEffect(
        Effect.suspend(() =>
          endBlocks !== 2
            ? Effect.fail(extractionError(new RangeError("Truncated tar archive."), "damaged"))
            : seenFile
              ? Effect.void
              : Effect.fail(
                  extractionError(new NotAFile("Tar archive contains no regular file."), "not-a-file"),
                ),
        ),
      ).pipe(Stream.drain),
    );
  });
