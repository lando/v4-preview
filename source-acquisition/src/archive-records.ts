import { gunzipSync } from "node:zlib";
import { SourceAcquisitionError } from "./errors.ts";

export const extractFailure = (message: string, remediation: string): SourceAcquisitionError =>
  new SourceAcquisitionError({ message, source: "archive", kind: "extract-failed", remediation });

const safeEntryPath = (entryName: string): string => {
  const segments = entryName
    .replace(/\\/gu, "/")
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  if (
    segments.some((part) => part === "..") ||
    /^[a-z]:/iu.test(segments[0] ?? "") ||
    entryName.includes("\0")
  ) {
    throw extractFailure(
      `Tarball entry escapes the extraction directory: ${entryName}`,
      "The archive contains an unsafe path; re-publish it without parent-directory entries.",
    );
  }
  return segments.join("/");
};

type ArchiveRecord =
  | { readonly kind: "directory"; readonly path: string }
  | {
      readonly kind: "file";
      readonly path: string;
      readonly executable: boolean;
      readonly bytes: Uint8Array;
    }
  | { readonly kind: "link"; readonly path: string; readonly target: string };

const headerText = (header: Buffer, start: number, end: number): string =>
  header.subarray(start, end).toString("utf8").replace(/\0.*$/su, "");

const headerOctal = (header: Buffer, start: number, end: number): number =>
  Number.parseInt(header.toString("ascii", start, end).replace(/[^0-7]/gu, "") || "0", 8);

const malformedPax = () =>
  extractFailure("Malformed PAX header in tar archive.", "Re-create the archive with a standard tar tool.");

/** Reads `<length> <key>=<value>\n` records, where the length counts the whole record in bytes. */
const paxRecords = (data: Buffer): Readonly<Record<string, string>> => {
  const records: Record<string, string> = Object.create(null);
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    const digits = space < 0 ? "" : data.toString("ascii", pos, space);
    const end = pos + Number(digits);
    const equals = data.indexOf(0x3d, space);
    if (!/^[1-9]\d*$/u.test(digits) || equals < 0 || equals >= end || data[end - 1] !== 0x0a)
      throw malformedPax();
    records[data.toString("utf8", space + 1, equals)] = data.toString("utf8", equals + 1, end - 1);
    pos = end;
  }
  return records;
};

const paxSize = (value: string): number => {
  const size = Number(value);
  if (!/^\d+$/u.test(value) || !Number.isSafeInteger(size)) throw malformedPax();
  return size;
};

const strictFailure = () =>
  extractFailure(
    "Invalid reviewed npm tar archive.",
    "Use a bounded USTAR archive with portable paths and regular files.",
  );

const strictOctal = (header: Buffer, start: number, end: number): number => {
  const field = header.subarray(start, end).toString("latin1");
  if (!/^ *[0-7]+[\0 ]*$/u.test(field)) throw strictFailure();
  return Number.parseInt(field.trimStart(), 8);
};

const strictText = (header: Buffer, start: number, end: number): string => {
  const bytes = header.subarray(start, end);
  const zero = bytes.indexOf(0);
  if (zero !== -1 && bytes.subarray(zero).some((byte) => byte !== 0)) throw strictFailure();
  return bytes.subarray(0, zero === -1 ? bytes.length : zero).toString("latin1");
};

const checkStrictPath = (path: string): void => {
  if (
    path
      .split("/")
      .some(
        (part) =>
          !/^[A-Za-z0-9._-]+$/u.test(part) ||
          part.endsWith(".") ||
          /^(?:(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)|\.git$)/iu.test(part),
      )
  )
    throw strictFailure();
};

export const archiveRecords = (
  archiveBytes: Uint8Array,
  options?: { readonly maxDecompressedBytes?: number; readonly strict?: boolean },
): Iterable<ArchiveRecord> => {
  const buffer = Buffer.from(archiveBytes);
  const maxOutputLength = options?.maxDecompressedBytes ?? 2 * 1024 ** 3;
  let tar = buffer;
  if (archiveBytes[0] === 0x1f && archiveBytes[1] === 0x8b) {
    try {
      tar = gunzipSync(buffer, { maxOutputLength });
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ERR_BUFFER_TOO_LARGE")
        throw extractFailure(
          `Tarball recipe source tarball exceeded the decompressed-size cap of ${maxOutputLength} bytes.`,
          "The archive is unreasonably large or likely malformed; re-publish a smaller archive and retry.",
        );
      throw cause;
    }
  }
  const strict = options?.strict === true;
  if (strict && (tar.length > maxOutputLength || tar.length % 512 !== 0)) throw strictFailure();
  return (function* (): Generator<ArchiveRecord> {
    let pos = 0;
    let count = 0;
    let global: Readonly<Record<string, string>> = {};
    let next: Readonly<Record<string, string>> = {};
    while (pos + 512 <= tar.length) {
      const header = tar.subarray(pos, pos + 512);
      if (strict && header.every((byte) => byte === 0)) {
        if (tar.length - pos < 1024 || tar.subarray(pos).some((byte) => byte !== 0)) throw strictFailure();
        return;
      }
      if (!strict && header[0] === 0) break;
      if (strict) {
        if (++count > 4096 || header.toString("latin1", 257, 265) !== "ustar\x0000") throw strictFailure();
        const checksum = header.reduce(
          (sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte),
          0,
        );
        if (checksum !== strictOctal(header, 148, 156) || strictText(header, 157, 257)) throw strictFailure();
      }
      const type = String.fromCharCode(header[156] || 0x30);
      const extendsNext = "LKxg".includes(type);
      if (strict && type !== "0" && type !== "5") throw strictFailure();
      const size = strict
        ? strictOctal(header, 124, 136)
        : !extendsNext && next.size
          ? paxSize(next.size)
          : headerOctal(header, 124, 136);
      const start = pos + 512;
      pos = start + Math.ceil(size / 512) * 512;
      if (start + size > tar.length)
        throw extractFailure("Truncated tar archive.", "Download a complete tar/tar.gz archive and retry.");
      if (strict && (pos > tar.length || tar.subarray(start + size, pos).some((byte) => byte !== 0)))
        throw strictFailure();
      const bytes = tar.subarray(start, start + size);
      if (extendsNext) {
        if (type === "g") global = { ...global, ...paxRecords(bytes) };
        else if (type === "x") next = { ...next, ...paxRecords(bytes) };
        else
          next = {
            ...next,
            [type === "L" ? "path" : "linkpath"]: bytes.toString("utf8").replace(/\0+$/u, ""),
          };
        continue;
      }
      const name = strict ? strictText(header, 0, 100) : headerText(header, 0, 100);
      const prefix = strict ? strictText(header, 345, 500) : headerText(header, 345, 500);
      // An empty PAX value cancels the global one and restores the header field.
      const fullName = (next.path ?? global.path) || (prefix === "" ? name : `${prefix}/${name}`);
      const target = (next.linkpath ?? global.linkpath) || headerText(header, 157, 257);
      next = {};
      const directory = type === "5" || (!strict && type === "0" && fullName.endsWith("/"));
      const mode = strict ? strictOctal(header, 100, 108) : headerOctal(header, 100, 108);
      const path = strict
        ? directory && fullName.endsWith("/")
          ? fullName.slice(0, -1)
          : fullName
        : safeEntryPath(fullName);
      if (strict) {
        if (!name || (directory && size !== 0)) throw strictFailure();
        checkStrictPath(path);
      }
      if (path === "") continue;
      if (directory) {
        yield { kind: "directory", path };
      } else if (type === "0") {
        yield { kind: "file", path, executable: (mode & 0o100) !== 0, bytes };
      } else if (type === "2") {
        yield { kind: "link", path, target };
      } else {
        throw extractFailure(
          `Unsupported ${type === "1" ? "hard link" : `tar entry type ${JSON.stringify(type)}`} in archive: ${fullName}`,
          "Re-create the archive with only regular files, directories, and symbolic links; GNU tar stores hard links as files with --hard-dereference.",
        );
      }
    }
    if (strict) throw strictFailure();
  })();
};
