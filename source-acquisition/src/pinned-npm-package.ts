import { createHash } from "node:crypto";
import { Effect } from "effect";
import { visit } from "jsonc-parser";
import { archiveRecords, extractFailure } from "./archive-records.ts";
import type { SourceAcquisitionError } from "./errors.ts";
import { verifyAuthoredNpmDigest } from "./npm-authored-integrity.ts";

interface PinnedPackage {
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly directories: ReadonlySet<string>;
}

interface ReviewedNpmPin {
  readonly name: string;
  readonly version: string;
  readonly integrity: { readonly algorithm: "sha256" | "sha384" | "sha512"; readonly hex: string };
}

const maxInputBytes = 16 * 1024 * 1024;
const maxBytes = 32 * 1024 * 1024;
const refusal = () =>
  extractFailure("Cannot verify the reviewed npm package.", "Use the original reviewed npm tarball.");

const verifyIdentity = (bytes: Uint8Array | undefined, pin: ReviewedNpmPin) => {
  if (bytes === undefined || bytes.length > 1024 * 1024) throw refusal();
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed: unknown = JSON.parse(text);
  const objects: Set<string>[] = [];
  const checkDepth = (path: readonly unknown[]) => {
    if (path.length > 64) throw refusal();
  };
  visit(
    text,
    {
      onError: () => {
        throw refusal();
      },
      onObjectBegin: (_o, _l, _r, _c, path) => {
        checkDepth(path());
        objects.push(new Set());
      },
      onArrayBegin: (_o, _l, _r, _c, path) => checkDepth(path()),
      onObjectEnd: () => {
        objects.pop();
      },
      onObjectProperty: (key) => {
        const keys = objects.at(-1);
        if (!keys || keys.has(key)) throw refusal();
        keys.add(key);
      },
    },
    { disallowComments: true, allowTrailingComma: false },
  );
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    !("name" in parsed) ||
    parsed.name !== pin.name ||
    !("version" in parsed) ||
    parsed.version !== pin.version
  )
    throw refusal();
};

/**
 * Verify a reviewed npm tarball and read its regular package files in memory.
 * Accepts USTAR, optionally gzip-compressed, with portable paths and no PAX or GNU extension records.
 */
export const readPinnedNpmPackage = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  pin: ReviewedNpmPin,
): Effect.fn.Return<PinnedPackage, SourceAcquisitionError> {
  if (bytes.length > maxInputBytes) return yield* refusal();
  const input = new Uint8Array(bytes);
  const actual = createHash(pin.integrity.algorithm).update(input).digest("hex");
  yield* verifyAuthoredNpmDigest("reviewed npm package", pin.integrity, actual);
  return yield* Effect.try({
    try: () => {
      const files = new Map<string, Uint8Array>();
      const paths = new Map<string, { path: string; kind: "directory" | "file"; implicit: boolean }>();
      for (const record of archiveRecords(input, { strict: true, maxDecompressedBytes: maxBytes })) {
        if (record.kind === "link") throw refusal();
        const segments = record.path.split("/");
        if (segments[0] !== "package" || (segments.length === 1 && record.kind !== "directory"))
          throw refusal();
        let path = "";
        for (const [index, part] of segments.entries()) {
          path = index === 0 ? part : `${path}/${part}`;
          const implicit = index < segments.length - 1;
          const kind = implicit ? "directory" : record.kind;
          const key = path.toLowerCase();
          const previous = paths.get(key);
          if (
            previous &&
            (previous.path !== path || previous.kind !== kind || (!implicit && !previous.implicit))
          )
            throw refusal();
          if (!previous || !implicit) paths.set(key, { path, kind, implicit });
        }
        if (record.kind === "file")
          files.set(record.path.slice("package/".length), new Uint8Array(record.bytes));
      }
      verifyIdentity(files.get("package.json"), pin);
      const directories = new Set<string>();
      for (const { path, kind } of paths.values()) {
        if (kind === "directory" && path !== "package") directories.add(path.slice("package/".length));
      }
      return { files, directories };
    },
    catch: refusal,
  });
});
