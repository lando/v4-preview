import { gzipSync } from "node:zlib";
import { encodeUstarHeader, endOfArchive, padToBlock } from "@lando/container-runtime/tar";

/**
 * A `package/`-prefixed ustar archive whose bytes depend only on the file list and
 * contents: the shared header encoder runs with a fixed mode, owner, and modification
 * time, so two builds from the same sources produce the same file. `Bun.Archive` stamps
 * the current time into every header.
 */
export const writeDeterministicTar = (files: ReadonlyMap<string, Uint8Array>): Uint8Array => {
  const blocks: Uint8Array[] = [];
  for (const name of [...files.keys()].sort()) {
    const body = files.get(name) ?? new Uint8Array();
    blocks.push(
      encodeUstarHeader(
        {
          name: `package/${name}`,
          size: body.byteLength,
          mode: 0o644,
          typeflag: "0",
          uid: 0,
          gid: 0,
          mtime: 0,
        },
        { longNames: "ustar-prefix" },
      ),
      body,
      new Uint8Array(padToBlock(body.byteLength)),
    );
  }
  blocks.push(endOfArchive());
  const tar = new Uint8Array(blocks.reduce((size, block) => size + block.byteLength, 0));
  let offset = 0;
  for (const block of blocks) {
    tar.set(block, offset);
    offset += block.byteLength;
  }
  return tar;
};

/**
 * Gzip with a normalized header: Node writes no modification time, but the compressor
 * hint and OS byte vary by host, so both are pinned to keep the archive byte-identical.
 */
const gzipDeterministic = (bytes: Uint8Array): Uint8Array => {
  const gzipped = new Uint8Array(gzipSync(bytes, { level: 9 }));
  gzipped[8] = 0;
  gzipped[9] = 3;
  return gzipped;
};

/** The npm-shaped SDK tarball: deterministic bytes for a fixed file map. */
export const deterministicPackageTarball = (files: ReadonlyMap<string, Uint8Array>): Uint8Array =>
  gzipDeterministic(writeDeterministicTar(files));
