import { createHash } from "node:crypto";
import { Effect } from "effect";
import { visit } from "jsonc-parser";
import { archiveRecords, extractFailure } from "./archive-records.ts";
import type { SourceAcquisitionError } from "./errors.ts";
import { checkNpmPackageDistIntegrity } from "./integrity.ts";
import { npmPackumentUrl } from "./npm.ts";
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

export interface ReviewedNpmEvidence {
  readonly registry: string;
  readonly metadataUrl: string;
  readonly packument: Uint8Array;
  readonly tarball: string;
}

const maxManifestBytes = 1024 * 1024;
const maxPackumentBytes = 4 * 1024 * 1024;
const maxInputBytes = 16 * 1024 * 1024;
const maxBytes = 32 * 1024 * 1024;
const refusal = () =>
  extractFailure("Cannot verify the reviewed npm package.", "Use the original reviewed npm tarball.");

const readJson = (bytes: Uint8Array | undefined, maxJsonBytes: number): unknown => {
  if (bytes === undefined || bytes.length > maxJsonBytes) throw refusal();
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
  return parsed;
};

const ownProperty = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key]
    : undefined;

const verifyIdentity = (value: unknown, pin: ReviewedNpmPin) => {
  if (ownProperty(value, "name") !== pin.name || ownProperty(value, "version") !== pin.version)
    throw refusal();
};

// These are offline comparisons. No evidence URL is a request or a grant.
const validRoute = (value: string, kind: "registry" | "tarball") => {
  const url = URL.parse(value);
  return (
    url !== null &&
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    (url.href === value || url.origin === value) &&
    !/[?#%]/u.test(value) &&
    !url.pathname.includes("//") &&
    (kind === "registry" || !url.pathname.endsWith("/"))
  );
};

const verifyEvidence = (input: Uint8Array, pin: ReviewedNpmPin, evidence: ReviewedNpmEvidence) => {
  if (
    !validRoute(evidence.registry, "registry") ||
    !validRoute(evidence.tarball, "tarball") ||
    evidence.metadataUrl !== npmPackumentUrl(evidence.registry, pin.name)
  )
    throw refusal();
  const packument = readJson(evidence.packument, maxPackumentBytes);
  if (ownProperty(packument, "name") !== pin.name) throw refusal();
  const version = ownProperty(ownProperty(packument, "versions"), pin.version);
  verifyIdentity(version, pin);
  const dist = ownProperty(version, "dist");
  if (ownProperty(dist, "tarball") !== evidence.tarball) throw refusal();
  const integrity = ownProperty(dist, "integrity");
  if (
    typeof integrity !== "string" ||
    integrity.trim() !== integrity ||
    !/^sha(?:256|384|512)-[A-Za-z0-9+/]+={0,2}$/u.test(integrity) ||
    checkNpmPackageDistIntegrity(input, { tarball: evidence.tarball, integrity }).status !== "verified"
  )
    throw refusal();

  const shasum = ownProperty(dist, "shasum");
  if (
    shasum !== undefined &&
    (typeof shasum !== "string" ||
      shasum.length !== 40 ||
      !/^[a-f0-9]+$/iu.test(shasum) ||
      checkNpmPackageDistIntegrity(input, { tarball: evidence.tarball, shasum }).status !== "verified")
  )
    throw refusal();
};

/**
 * Verify a reviewed npm tarball and read its regular package files in memory.
 * Optional registry evidence must bind the exact version and tarball to the same bytes.
 * Accepts USTAR, optionally gzip-compressed, with portable paths and no PAX or GNU extension records.
 */
export const readPinnedNpmPackage = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  pin: ReviewedNpmPin,
  evidence?: ReviewedNpmEvidence,
): Effect.fn.Return<PinnedPackage, SourceAcquisitionError> {
  if (bytes.length > maxInputBytes) return yield* refusal();
  const input = new Uint8Array(bytes);
  const actual = createHash(pin.integrity.algorithm).update(input).digest("hex");
  yield* verifyAuthoredNpmDigest("reviewed npm package", pin.integrity, actual);
  return yield* Effect.try({
    try: () => {
      if (evidence !== undefined) verifyEvidence(input, pin, evidence);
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
      verifyIdentity(readJson(files.get("package.json"), maxManifestBytes), pin);
      const directories = new Set<string>();
      for (const { path, kind } of paths.values()) {
        if (kind === "directory" && path !== "package") directories.add(path.slice("package/".length));
      }
      return { files, directories };
    },
    catch: refusal,
  });
});
