import { describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateRawSync, gzipSync } from "node:zlib";
import { Cause, Effect, Exit } from "effect";

import { CATATONIT_MANIFEST, LEGACY_NATIVE_INIT_BRIDGE_VERSION } from "../src/catatonit-provision.ts";
import {
  type ExtractEntries,
  ProviderRuntimeExtractError,
  extractRuntimeArchiveEntries,
  installRuntimeBundle,
} from "../src/runtime-extract.ts";
import { catatonitFixture } from "./fixtures/catatonit.ts";

const encoder = new TextEncoder();

const expectFailure = <A, E>(exit: Exit.Exit<A, E>): E => {
  if (!Exit.isFailure(exit)) {
    throw new Error("expected effect to fail");
  }
  const failure = Cause.findErrorOption(exit.cause);
  if (failure._tag !== "Some") {
    throw new Error(`expected a tagged failure, got ${JSON.stringify(exit.cause)}`);
  }
  return failure.value;
};

const octal = (value: number, length: number): string => `${value.toString(8).padStart(length - 1, "0")}\0`;

interface TarEntrySpec {
  readonly path: string;
  readonly bytes?: Uint8Array;
  readonly mode?: number;
  readonly typeflag?: string;
}

const splitTarName = (path: string): { readonly name: string; readonly prefix: string } => {
  if (path.length <= 100) return { name: path, prefix: "" };
  const slash = path.lastIndexOf("/", path.length - 101);
  if (slash <= 0) throw new Error(`test tar path is too long: ${path}`);
  return { name: path.slice(slash + 1), prefix: path.slice(0, slash) };
};

const tarHeader = (entry: TarEntrySpec): Uint8Array => {
  const bytes = entry.bytes ?? new Uint8Array();
  const header = new Uint8Array(512);
  const { name, prefix } = splitTarName(entry.path);
  header.set(Buffer.from(name, "latin1"), 0);
  header.set(Buffer.from(octal(entry.mode ?? 0o644, 8), "ascii"), 100);
  header.set(Buffer.from(octal(0, 8), "ascii"), 108);
  header.set(Buffer.from(octal(0, 8), "ascii"), 116);
  header.set(Buffer.from(octal(bytes.byteLength, 12), "ascii"), 124);
  header.set(Buffer.from(octal(0, 12), "ascii"), 136);
  header.fill(0x20, 148, 156);
  header[156] = (entry.typeflag ?? "0").charCodeAt(0);
  header.set(Buffer.from("ustar\0", "ascii"), 257);
  header.set(Buffer.from("00", "ascii"), 263);
  header.set(Buffer.from(prefix, "latin1"), 345);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.set(Buffer.from(octal(checksum, 8), "ascii"), 148);
  return header;
};

const buildTarGz = (entries: ReadonlyArray<TarEntrySpec>): Uint8Array => {
  const chunks: Uint8Array[] = [];
  for (const entry of entries) {
    const bytes = entry.bytes ?? new Uint8Array();
    chunks.push(tarHeader(entry));
    chunks.push(bytes);
    const padding = (512 - (bytes.byteLength % 512)) % 512;
    if (padding > 0) chunks.push(new Uint8Array(padding));
  }
  chunks.push(new Uint8Array(1024));
  return gzipSync(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
};

const crc32Table = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff;
  for (const byte of bytes) {
    const tableValue = crc32Table[(c ^ byte) & 0xff];
    if (tableValue === undefined) throw new Error("CRC32 table lookup failed");
    c = tableValue ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
};

interface ZipEntrySpec {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly mode?: number;
  readonly compression?: 0 | 8;
}

const buildZip = (entries: ReadonlyArray<ZipEntrySpec>): Uint8Array => {
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const compression = entry.compression ?? 0;
    const compressedBytes = compression === 8 ? deflateRawSync(Buffer.from(entry.bytes)) : entry.bytes;
    const crc = crc32(entry.bytes);
    const local = Buffer.alloc(30 + nameBytes.byteLength);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(compression, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressedBytes.byteLength, 18);
    local.writeUInt32LE(entry.bytes.byteLength, 22);
    local.writeUInt16LE(nameBytes.byteLength, 26);
    nameBytes.copy(local, 30);
    localChunks.push(local, Buffer.from(compressedBytes));

    const central = Buffer.alloc(46 + nameBytes.byteLength);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(compression, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressedBytes.byteLength, 20);
    central.writeUInt32LE(entry.bytes.byteLength, 24);
    central.writeUInt16LE(nameBytes.byteLength, 28);
    central.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(localOffset, 42);
    nameBytes.copy(central, 46);
    centralChunks.push(central);
    localOffset += local.byteLength + compressedBytes.byteLength;
  }

  const centralDirectory = Buffer.concat(centralChunks.map((chunk) => Buffer.from(chunk)));
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.byteLength, 12);
  eocd.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...localChunks.map((chunk) => Buffer.from(chunk)), centralDirectory, eocd]);
};

const buildStoredZip = (name: string, bytes: Uint8Array, mode = 0o100644): Uint8Array => {
  return buildZip([{ name, bytes, mode }]);
};

const expectCapError = (action: () => unknown, cap: number): ProviderRuntimeExtractError => {
  try {
    action();
  } catch (cause) {
    expect(cause).toBeInstanceOf(ProviderRuntimeExtractError);
    const error = cause as ProviderRuntimeExtractError;
    expect(error.message).toContain(`${cap}`);
    expect(error.remediation).toContain("LANDO_RUNTIME_BUNDLE_MAX_DECOMPRESSED_BYTES");
    return error;
  }
  throw new Error("expected runtime extraction to fail on decompressed-size cap");
};

const makeTempRuntimeBinDir = async (): Promise<{
  readonly root: string;
  readonly runtimeBinDir: string;
}> => {
  const root = await mkdtemp(join(tmpdir(), "lando-runtime-extract-"));
  return { root, runtimeBinDir: join(root, "runtime", "bin") };
};

describe("installRuntimeBundle", () => {
  test("extracts a tar.gz runtime bundle and sets executable bits", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const archiveBytes = buildTarGz([
        { path: "podman", bytes: encoder.encode("podman") },
        { path: "gvproxy", bytes: encoder.encode("gvproxy") },
      ]);

      const result = await Effect.runPromise(
        installRuntimeBundle({ archiveBytes, version: "0.0.1", runtimeBinDir, platform: "linux" }),
      );

      expect(result).toEqual({ installed: true, runtimeBinDir, version: "0.0.1" });
      expect(existsSync(join(runtimeBinDir, "podman"))).toBe(true);
      expect(existsSync(join(runtimeBinDir, "gvproxy"))).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(join(runtimeBinDir, "podman")).mode & 0o111).not.toBe(0);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("installs published bundles packaged under a top-level bin directory", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const archiveBytes = buildTarGz([
        { path: "bin/podman", bytes: encoder.encode("podman") },
        { path: "bin/fuse-overlayfs", bytes: encoder.encode("fuse-overlayfs") },
        { path: "bin/licenses/podman/LICENSE", bytes: encoder.encode("upstream-license-bytes") },
        { path: "bin/licenses/THIRD_PARTY_NOTICES.md", bytes: encoder.encode("source-links") },
      ]);

      await Effect.runPromise(
        installRuntimeBundle({ archiveBytes, version: "0.0.1", runtimeBinDir, platform: "linux" }),
      );

      expect(existsSync(join(runtimeBinDir, "podman"))).toBe(true);
      expect(existsSync(join(runtimeBinDir, "fuse-overlayfs"))).toBe(true);
      expect(await readFile(join(runtimeBinDir, "podman"), "utf8")).toBe("podman");
      expect(await readFile(join(runtimeBinDir, "licenses/podman/LICENSE"), "utf8")).toBe(
        "upstream-license-bytes",
      );
      expect(await readFile(join(runtimeBinDir, "licenses/THIRD_PARTY_NOTICES.md"), "utf8")).toBe(
        "source-links",
      );
      expect(existsSync(join(runtimeBinDir, "bin", "podman"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects a nested-only stored zip without replacing the working runtime", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes: new Uint8Array([1]),
          version: "0.0.1",
          runtimeBinDir,
          platform: "linux",
          extractImpl: () => [{ path: "podman", bytes: encoder.encode("working-podman"), mode: 0o755 }],
        }),
      );
      const archiveBytes = buildStoredZip("nested/podman", encoder.encode("zip-podman"));

      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({ archiveBytes, version: "0.0.2", runtimeBinDir, platform: "linux" }),
      );

      expect(expectFailure(exit)).toBeInstanceOf(ProviderRuntimeExtractError);
      expect(await readFile(join(runtimeBinDir, "podman"), "utf8")).toBe("working-podman");
      expect((await readFile(join(runtimeBinDir, ".runtime-installed-version"), "utf8")).trim()).toBe(
        "0.0.1",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("installs a stored zip containing the required runtime entrypoint", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const archiveBytes = buildStoredZip("podman", encoder.encode("zip-podman"));

      const result = await Effect.runPromise(
        installRuntimeBundle({ archiveBytes, version: "0.0.1", runtimeBinDir, platform: "linux" }),
      );

      expect(result.installed).toBe(true);
      expect(await readFile(join(runtimeBinDir, "podman"), "utf8")).toBe("zip-podman");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects non-archive magic bytes", () => {
    expect(() => extractRuntimeArchiveEntries(encoder.encode("not an archive"))).toThrow(
      ProviderRuntimeExtractError,
    );
  });

  test("rejects tar.gz runtime bundles exceeding an explicit decompressed-size cap", () => {
    const cap = 1024;
    const archiveBytes = buildTarGz([{ path: "podman", bytes: new Uint8Array(64 * 1024) }]);

    expectCapError(() => extractRuntimeArchiveEntries(archiveBytes, { maxDecompressedBytes: cap }), cap);
  });

  test("rejects a deflated ZIP entry expanding over the decompressed-size cap", () => {
    const cap = 1024;
    const archiveBytes = buildZip([{ name: "podman", bytes: new Uint8Array(64 * 1024), compression: 8 }]);

    expectCapError(() => extractRuntimeArchiveEntries(archiveBytes, { maxDecompressedBytes: cap }), cap);
  });

  test("rejects ZIP entries that cumulatively exceed the decompressed-size cap", () => {
    const cap = 1024;
    const archiveBytes = buildZip([
      { name: "podman", bytes: new Uint8Array(700), compression: 8 },
      { name: "gvproxy", bytes: new Uint8Array(700), compression: 8 },
    ]);

    expectCapError(() => extractRuntimeArchiveEntries(archiveBytes, { maxDecompressedBytes: cap }), cap);
  });

  test("extracts archives just under the decompressed-size cap byte-for-byte", () => {
    const podman = encoder.encode("podman".repeat(50));
    const gvproxy = encoder.encode("gvproxy".repeat(50));
    const cap = podman.byteLength + gvproxy.byteLength + 1;
    const archiveBytes = buildZip([
      { name: "podman", bytes: podman, compression: 8 },
      { name: "gvproxy", bytes: gvproxy },
    ]);

    const entries = extractRuntimeArchiveEntries(archiveBytes, { maxDecompressedBytes: cap });

    expect(entries.map((entry) => entry.path)).toEqual(["podman", "gvproxy"]);
    expect(entries[0]?.bytes).toEqual(podman);
    expect(entries[1]?.bytes).toEqual(gvproxy);
  });

  test("uses env-var decompressed-size cap unless an explicit option overrides it", () => {
    const cap = 1024;
    const previous = process.env.LANDO_RUNTIME_BUNDLE_MAX_DECOMPRESSED_BYTES;
    const archiveBytes = buildTarGz([{ path: "podman", bytes: new Uint8Array(2048) }]);
    try {
      process.env.LANDO_RUNTIME_BUNDLE_MAX_DECOMPRESSED_BYTES = `${cap}`;

      expectCapError(() => extractRuntimeArchiveEntries(archiveBytes), cap);
      expect(extractRuntimeArchiveEntries(archiveBytes, { maxDecompressedBytes: 4096 })).toHaveLength(1);
    } finally {
      if (previous === undefined) {
        Reflect.deleteProperty(process.env, "LANDO_RUNTIME_BUNDLE_MAX_DECOMPRESSED_BYTES");
      } else {
        process.env.LANDO_RUNTIME_BUNDLE_MAX_DECOMPRESSED_BYTES = previous;
      }
    }
  });

  test("rejects tar traversal entries without writing runtimeBinDir", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const archiveBytes = buildTarGz([{ path: "../escape", bytes: encoder.encode("evil") }]);
      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({ archiveBytes, version: "0.0.1", runtimeBinDir, platform: "linux" }),
      );
      const failure = expectFailure(exit);
      expect(failure).toBeInstanceOf(ProviderRuntimeExtractError);
      expect((failure as ProviderRuntimeExtractError).remediation).toBeDefined();
      expect(existsSync(runtimeBinDir)).toBe(false);
      expect(existsSync(join(dirname(runtimeBinDir), "escape"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects absolute tar entries without writing runtimeBinDir", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const archiveBytes = buildTarGz([{ path: "/etc/evil", bytes: encoder.encode("evil") }]);
      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({ archiveBytes, version: "0.0.1", runtimeBinDir, platform: "linux" }),
      );
      expect(expectFailure(exit)).toBeInstanceOf(ProviderRuntimeExtractError);
      expect(existsSync(runtimeBinDir)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects tar symlink entries without writing runtimeBinDir", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const archiveBytes = buildTarGz([{ path: "podman", typeflag: "2" }]);
      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({ archiveBytes, version: "0.0.1", runtimeBinDir, platform: "linux" }),
      );
      expect(expectFailure(exit)).toBeInstanceOf(ProviderRuntimeExtractError);
      expect(existsSync(runtimeBinDir)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects tar hardlink entries without writing runtimeBinDir", async () => {
    // Given: a runtime archive whose required executable is represented as a hardlink.
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const archiveBytes = buildTarGz([{ path: "podman", typeflag: "1" }]);

      // When: installation validates the strict runtime archive.
      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({ archiveBytes, version: "0.0.1", runtimeBinDir, platform: "linux" }),
      );

      // Then: publication fails closed without creating the destination.
      expect(expectFailure(exit)).toBeInstanceOf(ProviderRuntimeExtractError);
      expect(existsSync(runtimeBinDir)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects traversal carried by a GNU longname without writing runtimeBinDir", async () => {
    // Given: a GNU longname header that assigns a traversal path to the following regular member.
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const archiveBytes = buildTarGz([
        { path: "././@LongLink", bytes: encoder.encode("../escape\0"), typeflag: "L" },
        { path: "placeholder", bytes: encoder.encode("podman") },
      ]);

      // When: installation parses the longname member.
      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({ archiveBytes, version: "0.0.1", runtimeBinDir, platform: "linux" }),
      );

      // Then: traversal is rejected before publication.
      expect(expectFailure(exit)).toBeInstanceOf(ProviderRuntimeExtractError);
      expect(existsSync(runtimeBinDir)).toBe(false);
      expect(existsSync(join(dirname(runtimeBinDir), "escape"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each([{ path: "C:\\runtime\\podman" }, { path: "\\\\server\\runtime\\podman" }])(
    "rejects rooted tar member $path",
    ({ path }) => {
      // Given: a tar entry rooted using a Windows drive or UNC spelling.
      const archiveBytes = buildTarGz([{ path, bytes: encoder.encode("podman") }]);

      // When/Then: strict extraction rejects the rooted member.
      expect(() => extractRuntimeArchiveEntries(archiveBytes)).toThrow(ProviderRuntimeExtractError);
    },
  );

  test.each([
    { name: "../podman", mode: 0o100755 },
    { name: "C:\\runtime\\podman", mode: 0o100755 },
    { name: "\\\\server\\runtime\\podman", mode: 0o100755 },
    { name: "podman", mode: 0o120777 },
  ])("rejects unsafe ZIP member $name with mode $mode", ({ name, mode }) => {
    // Given: ZIP metadata identifying a traversal, rooted path, or symbolic link.
    const archiveBytes = buildZip([{ name, bytes: encoder.encode("podman"), mode }]);

    // When/Then: strict extraction rejects the entry.
    expect(() => extractRuntimeArchiveEntries(archiveBytes)).toThrow(ProviderRuntimeExtractError);
  });

  test("leaves only the existing destination parent after a post-staging validation failure", async () => {
    // Given: a valid archive that lacks the required runtime entrypoint.
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    const runtimeParent = dirname(runtimeBinDir);
    try {
      const archiveBytes = buildTarGz([{ path: "other", bytes: encoder.encode("helper") }]);

      // When: installation stages the member but rejects the incomplete runtime.
      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({ archiveBytes, version: "0.0.1", runtimeBinDir, platform: "linux" }),
      );

      // Then: staged files and the destination are absent while the created parent remains empty.
      expect(expectFailure(exit)).toBeInstanceOf(ProviderRuntimeExtractError);
      expect(existsSync(runtimeBinDir)).toBe(false);
      expect(await Array.fromAsync(new Bun.Glob("*").scan({ cwd: runtimeParent, onlyFiles: false }))).toEqual(
        [],
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects empty extracted archives without replacing an installed runtime", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes: new Uint8Array([1]),
          version: "0.0.1",
          runtimeBinDir,
          platform: "linux",
          extractImpl: () => [{ path: "podman", bytes: encoder.encode("old-podman"), mode: 0o755 }],
        }),
      );

      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({
          archiveBytes: buildTarGz([{ path: "empty-dir", typeflag: "5" }]),
          version: "0.0.2",
          runtimeBinDir,
          platform: "linux",
        }),
      );

      expect(expectFailure(exit)).toBeInstanceOf(ProviderRuntimeExtractError);
      expect(await readFile(join(runtimeBinDir, "podman"), "utf8")).toBe("old-podman");
      expect((await readFile(join(runtimeBinDir, ".runtime-installed-version"), "utf8")).trim()).toBe(
        "0.0.1",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails installation when the runtime bundle exceeds maxDecompressedBytes", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const cap = 1024;
      const archiveBytes = buildTarGz([{ path: "podman", bytes: new Uint8Array(64 * 1024) }]);

      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({
          archiveBytes,
          version: "0.0.1",
          runtimeBinDir,
          platform: "linux",
          maxDecompressedBytes: cap,
        }),
      );

      const failure = expectFailure(exit);
      expect(failure).toBeInstanceOf(ProviderRuntimeExtractError);
      expect((failure as ProviderRuntimeExtractError).message).toContain(`${cap}`);
      expect((failure as ProviderRuntimeExtractError).remediation).toContain(
        "LANDO_RUNTIME_BUNDLE_MAX_DECOMPRESSED_BYTES",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not call extractImpl when the installed version marker matches", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      let calls = 0;
      const extractImpl: ExtractEntries = () => {
        calls += 1;
        return [{ path: "podman", bytes: encoder.encode("podman"), mode: 0o755 }];
      };

      const first = await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes: new Uint8Array([1]),
          version: "0.0.1",
          runtimeBinDir,
          platform: "linux",
          extractImpl,
        }),
      );
      const second = await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes: new Uint8Array([1]),
          version: "0.0.1",
          runtimeBinDir,
          platform: "linux",
          extractImpl,
        }),
      );

      expect(first.installed).toBe(true);
      expect(second).toEqual({ installed: false, runtimeBinDir, version: "0.0.1" });
      expect(calls).toBe(1);
      expect((await readFile(join(runtimeBinDir, ".runtime-installed-version"), "utf8")).trim()).toBe(
        "0.0.1",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("repairs the old nested bin layout even when the version marker matches", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      await mkdir(join(runtimeBinDir, "bin"), { recursive: true });
      await writeFile(join(runtimeBinDir, ".runtime-installed-version"), "0.0.1\n");
      await writeFile(join(runtimeBinDir, "bin", "podman"), "old-podman");
      const archiveBytes = buildTarGz([{ path: "bin/podman", bytes: encoder.encode("new-podman") }]);

      const result = await Effect.runPromise(
        installRuntimeBundle({ archiveBytes, version: "0.0.1", runtimeBinDir, platform: "linux" }),
      );

      expect(result).toEqual({ installed: true, runtimeBinDir, version: "0.0.1" });
      expect(await readFile(join(runtimeBinDir, "podman"), "utf8")).toBe("new-podman");
      expect(existsSync(join(runtimeBinDir, "bin", "podman"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("accepts an existing windows podman.exe when the version marker matches", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      await mkdir(runtimeBinDir, { recursive: true });
      await writeFile(join(runtimeBinDir, ".runtime-installed-version"), "0.0.1\n");
      await writeFile(join(runtimeBinDir, "podman.exe"), "podman");
      await writeFile(join(runtimeBinDir, "gvproxy.exe"), "gvproxy");
      await writeFile(join(runtimeBinDir, "win-sshproxy.exe"), "win-sshproxy");
      let calls = 0;

      const result = await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes: new Uint8Array([1]),
          version: "0.0.1",
          runtimeBinDir,
          platform: "win32",
          extractImpl: () => {
            calls += 1;
            return [{ path: "bin/podman.exe", bytes: encoder.encode("new-podman"), mode: 0o755 }];
          },
        }),
      );

      expect(result).toEqual({ installed: false, runtimeBinDir, version: "0.0.1" });
      expect(calls).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test.each(["gvproxy.exe", "win-sshproxy.exe"])(
    "reinstalls a matching Windows runtime when %s is missing",
    async (missingHelper) => {
      const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
      try {
        await mkdir(runtimeBinDir, { recursive: true });
        await writeFile(join(runtimeBinDir, ".runtime-installed-version"), "0.0.1\n");
        for (const name of ["podman.exe", "gvproxy.exe", "win-sshproxy.exe"]) {
          if (name !== missingHelper) await writeFile(join(runtimeBinDir, name), `old-${name}`);
        }

        const result = await Effect.runPromise(
          installRuntimeBundle({
            archiveBytes: new Uint8Array([1]),
            version: "0.0.1",
            runtimeBinDir,
            platform: "win32",
            extractImpl: () =>
              ["podman.exe", "gvproxy.exe", "win-sshproxy.exe"].map((name) => ({
                path: `bin/${name}`,
                bytes: encoder.encode(`new-${name}`),
                mode: 0o755,
              })),
          }),
        );

        expect(result).toEqual({ installed: true, runtimeBinDir, version: "0.0.1" });
        expect(await readFile(join(runtimeBinDir, missingHelper), "utf8")).toBe(`new-${missingHelper}`);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("helper-bearing recipe payload verifies catatonit and license notices before publish", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const fixture = catatonitFixture();
      const archiveBytes = buildTarGz([
        { path: "podman", bytes: encoder.encode("podman"), mode: 0o755 },
        { path: "catatonit", bytes: fixture.elf, mode: 0o755 },
        { path: "licenses/catatonit/COPYING", bytes: fixture.licenseBytes, mode: 0o644 },
      ]);
      const result = await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes,
          version: CATATONIT_MANIFEST.recipeRuntimeVersion,
          runtimeBinDir,
          platform: "linux",
          arch: "x64",
          nativeInitHelper: fixture.pkg,
        }),
      );
      expect(result.installed).toBe(true);
      expect(new Uint8Array(await readFile(join(runtimeBinDir, "catatonit")))).toEqual(
        new Uint8Array(fixture.elf),
      );
      expect(await readFile(join(runtimeBinDir, "licenses/catatonit/COPYING"), "utf8")).toBe(
        new TextDecoder().decode(fixture.licenseBytes),
      );
      if (process.platform !== "win32") {
        expect(statSync(join(runtimeBinDir, "licenses/catatonit/COPYING")).mode & 0o777).toBe(0o644);
        expect(statSync(join(runtimeBinDir, "catatonit")).mode & 0o777).toBe(0o755);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("helper-bearing recipe rejects a corrupt bundled helper without install", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const fixture = catatonitFixture();
      const archiveBytes = buildTarGz([
        { path: "podman", bytes: encoder.encode("podman") },
        { path: "catatonit", bytes: encoder.encode("not-elf"), mode: 0o755 },
      ]);
      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({
          archiveBytes,
          version: CATATONIT_MANIFEST.recipeRuntimeVersion,
          runtimeBinDir,
          platform: "linux",
          arch: "x64",
          nativeInitHelper: fixture.pkg,
        }),
      );
      expect(expectFailure(exit)).toBeInstanceOf(ProviderRuntimeExtractError);
      expect(existsSync(runtimeBinDir)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("helper-bearing recipe rejects a missing bundled helper", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const fixture = catatonitFixture();
      const archiveBytes = buildTarGz([{ path: "podman", bytes: encoder.encode("podman") }]);
      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({
          archiveBytes,
          version: CATATONIT_MANIFEST.recipeRuntimeVersion,
          runtimeBinDir,
          platform: "linux",
          arch: "x64",
          nativeInitHelper: fixture.pkg,
        }),
      );
      expect(expectFailure(exit)).toBeInstanceOf(ProviderRuntimeExtractError);
      expect(existsSync(runtimeBinDir)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("helper-bearing install rejects a host architecture without a pinned helper", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({
          archiveBytes: buildTarGz([{ path: "podman", bytes: encoder.encode("podman") }]),
          version: CATATONIT_MANIFEST.recipeRuntimeVersion,
          runtimeBinDir,
          platform: "linux",
          arch: "riscv64",
        }),
      );
      expect(expectFailure(exit)).toBeInstanceOf(ProviderRuntimeExtractError);
      expect(existsSync(runtimeBinDir)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("same-version helper-bearing install re-extracts when on-disk helper is damaged", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const fixture = catatonitFixture();
      const archiveBytes = buildTarGz([
        { path: "podman", bytes: encoder.encode("podman"), mode: 0o755 },
        { path: "catatonit", bytes: fixture.elf, mode: 0o755 },
        { path: "licenses/catatonit/COPYING", bytes: fixture.licenseBytes, mode: 0o644 },
      ]);
      await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes,
          version: CATATONIT_MANIFEST.recipeRuntimeVersion,
          runtimeBinDir,
          platform: "linux",
          arch: "x64",
          nativeInitHelper: fixture.pkg,
        }),
      );
      await writeFile(join(runtimeBinDir, "catatonit"), "damaged");
      let calls = 0;
      const result = await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes: new Uint8Array([1]),
          version: CATATONIT_MANIFEST.recipeRuntimeVersion,
          runtimeBinDir,
          platform: "linux",
          arch: "x64",
          nativeInitHelper: fixture.pkg,
          extractImpl: () => {
            calls += 1;
            return [
              { path: "podman", bytes: encoder.encode("podman"), mode: 0o755 },
              { path: "catatonit", bytes: fixture.elf, mode: 0o755 },
              { path: "licenses/catatonit/COPYING", bytes: fixture.licenseBytes, mode: 0o644 },
            ];
          },
        }),
      );
      expect(result.installed).toBe(true);
      expect(calls).toBe(1);
      expect(new Uint8Array(await readFile(join(runtimeBinDir, "catatonit")))).toEqual(
        new Uint8Array(fixture.elf),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("helper-bearing recipe rejects nested basename helper lookalikes", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const fixture = catatonitFixture();
      const archiveBytes = buildTarGz([
        { path: "podman", bytes: encoder.encode("podman"), mode: 0o755 },
        { path: "nested/catatonit", bytes: fixture.elf, mode: 0o755 },
        { path: "licenses/catatonit/COPYING", bytes: fixture.licenseBytes, mode: 0o644 },
      ]);
      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({
          archiveBytes,
          version: CATATONIT_MANIFEST.recipeRuntimeVersion,
          runtimeBinDir,
          platform: "linux",
          arch: "x64",
          nativeInitHelper: fixture.pkg,
        }),
      );
      expect(expectFailure(exit)).toBeInstanceOf(ProviderRuntimeExtractError);
      expect(existsSync(runtimeBinDir)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("helper-bearing recipe rejects missing packaged license notices", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const fixture = catatonitFixture();
      const archiveBytes = buildTarGz([
        { path: "podman", bytes: encoder.encode("podman"), mode: 0o755 },
        { path: "catatonit", bytes: fixture.elf, mode: 0o755 },
      ]);
      const exit = await Effect.runPromiseExit(
        installRuntimeBundle({
          archiveBytes,
          version: CATATONIT_MANIFEST.recipeRuntimeVersion,
          runtimeBinDir,
          platform: "linux",
          arch: "x64",
          nativeInitHelper: fixture.pkg,
        }),
      );
      expect(expectFailure(exit)).toBeInstanceOf(ProviderRuntimeExtractError);
      expect(existsSync(runtimeBinDir)).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("helper-bearing same-version reuses offline when helper and notices remain valid", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const fixture = catatonitFixture();
      const archiveBytes = buildTarGz([
        { path: "podman", bytes: encoder.encode("podman"), mode: 0o755 },
        { path: "catatonit", bytes: fixture.elf, mode: 0o755 },
        { path: "licenses/catatonit/COPYING", bytes: fixture.licenseBytes, mode: 0o644 },
      ]);
      await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes,
          version: CATATONIT_MANIFEST.recipeRuntimeVersion,
          runtimeBinDir,
          platform: "linux",
          arch: "x64",
          nativeInitHelper: fixture.pkg,
        }),
      );
      let calls = 0;
      const result = await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes: new Uint8Array([1]),
          version: CATATONIT_MANIFEST.recipeRuntimeVersion,
          runtimeBinDir,
          platform: "linux",
          arch: "x64",
          nativeInitHelper: fixture.pkg,
          extractImpl: () => {
            calls += 1;
            return [{ path: "podman", bytes: encoder.encode("x"), mode: 0o755 }];
          },
        }),
      );
      expect(result).toEqual({
        installed: false,
        runtimeBinDir,
        version: CATATONIT_MANIFEST.recipeRuntimeVersion,
      });
      expect(calls).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("helper-bearing same-version re-extracts when notices are missing", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const fixture = catatonitFixture();
      const archiveBytes = buildTarGz([
        { path: "podman", bytes: encoder.encode("podman"), mode: 0o755 },
        { path: "catatonit", bytes: fixture.elf, mode: 0o755 },
        { path: "licenses/catatonit/COPYING", bytes: fixture.licenseBytes, mode: 0o644 },
      ]);
      await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes,
          version: CATATONIT_MANIFEST.recipeRuntimeVersion,
          runtimeBinDir,
          platform: "linux",
          arch: "x64",
          nativeInitHelper: fixture.pkg,
        }),
      );
      await rm(join(runtimeBinDir, "licenses"), { recursive: true, force: true });
      let calls = 0;
      const result = await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes: new Uint8Array([1]),
          version: CATATONIT_MANIFEST.recipeRuntimeVersion,
          runtimeBinDir,
          platform: "linux",
          arch: "x64",
          nativeInitHelper: fixture.pkg,
          extractImpl: () => {
            calls += 1;
            return [
              { path: "podman", bytes: encoder.encode("podman"), mode: 0o755 },
              { path: "catatonit", bytes: fixture.elf, mode: 0o755 },
              { path: "licenses/catatonit/COPYING", bytes: fixture.licenseBytes, mode: 0o644 },
            ];
          },
        }),
      );
      expect(result.installed).toBe(true);
      expect(calls).toBe(1);
      expect(await readFile(join(runtimeBinDir, "licenses/catatonit/COPYING"), "utf8")).toBe(
        new TextDecoder().decode(fixture.licenseBytes),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("legacy 0.1.7 same-version install does not require a bundled helper", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      await mkdir(runtimeBinDir, { recursive: true });
      await writeFile(
        join(runtimeBinDir, ".runtime-installed-version"),
        `${LEGACY_NATIVE_INIT_BRIDGE_VERSION}\n`,
      );
      await writeFile(join(runtimeBinDir, "podman"), "podman");
      await chmod(join(runtimeBinDir, "podman"), 0o755);
      let calls = 0;
      const result = await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes: new Uint8Array([1]),
          version: LEGACY_NATIVE_INIT_BRIDGE_VERSION,
          runtimeBinDir,
          platform: "linux",
          extractImpl: () => {
            calls += 1;
            return [{ path: "podman", bytes: encoder.encode("new"), mode: 0o755 }];
          },
        }),
      );
      expect(result).toEqual({
        installed: false,
        runtimeBinDir,
        version: LEGACY_NATIVE_INIT_BRIDGE_VERSION,
      });
      expect(calls).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("reinstalls a matching POSIX runtime when podman lacks execute permission", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      await mkdir(runtimeBinDir, { recursive: true });
      await writeFile(join(runtimeBinDir, ".runtime-installed-version"), "0.0.1\n");
      await writeFile(join(runtimeBinDir, "podman"), "old-non-exec");
      await chmod(join(runtimeBinDir, "podman"), 0o644);
      let calls = 0;

      const result = await Effect.runPromise(
        installRuntimeBundle({
          archiveBytes: new Uint8Array([1]),
          version: "0.0.1",
          runtimeBinDir,
          platform: "linux",
          extractImpl: () => {
            calls += 1;
            return [{ path: "podman", bytes: encoder.encode("reinstalled-podman"), mode: 0o755 }];
          },
        }),
      );

      expect(result).toEqual({ installed: true, runtimeBinDir, version: "0.0.1" });
      expect(calls).toBe(1);
      expect(await readFile(join(runtimeBinDir, "podman"), "utf8")).toBe("reinstalled-podman");
      expect(statSync(join(runtimeBinDir, "podman")).mode & 0o111).not.toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("atomically replaces stale files on version change", async () => {
    const { root, runtimeBinDir } = await makeTempRuntimeBinDir();
    try {
      const install = (version: string, path: string) =>
        installRuntimeBundle({
          archiveBytes: new Uint8Array([1]),
          version,
          runtimeBinDir,
          platform: "linux",
          extractImpl: () => [
            { path: "podman", bytes: encoder.encode(`podman-${version}`), mode: 0o755 },
            { path, bytes: encoder.encode(path), mode: 0o755 },
          ],
        });

      await Effect.runPromise(install("0.0.1", "old-only"));
      await Effect.runPromise(install("0.0.2", "new-only"));

      expect(existsSync(join(runtimeBinDir, "old-only"))).toBe(false);
      expect(existsSync(join(runtimeBinDir, "new-only"))).toBe(true);
      expect((await readFile(join(runtimeBinDir, ".runtime-installed-version"), "utf8")).trim()).toBe(
        "0.0.2",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
