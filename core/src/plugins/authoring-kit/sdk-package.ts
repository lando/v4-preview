import { join } from "node:path";

import { sha256Hex } from "@lando/sdk/digest";

import { SDK_MARKER_FILE } from "./catalog.ts";
import { type KitContentEntry, kitContentDigest } from "./descriptor.ts";
import { assertSdkDeclarationReceipt } from "./sdk-receipt.ts";
import { normalizeLineEndings, sdkSourceFiles } from "./sdk-tree.ts";

/**
 * Declaration-receipt API. `scripts/build-sdk-declarations.ts` imports it from here: the
 * generator writes the receipt after compiling, and packing a real workspace refuses a
 * stale or missing one.
 */
export {
  SDK_DECLARATION_RECEIPT_FILE,
  type SdkDeclarationReceipt,
  readSdkDeclarationReceipt,
  sdkContentDigest,
  sdkDeclarationReceiptPath,
  writeSdkDeclarationReceipt,
} from "./sdk-receipt.ts";

import { deterministicPackageTarball } from "./tarball.ts";

interface SdkManifest {
  readonly name: string;
  readonly version: string;
  readonly exports: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
}

export type { SdkSourceFile } from "./sdk-tree.ts";

export interface SdkExport {
  readonly key: string;
  /** Declaration the authoring project typechecks against. */
  readonly types: string;
  /** TypeScript source Bun executes when the plugin's tests import the SDK. */
  readonly source: string;
}

/** Declarations live beside the sources under `dist`, with the same subpath layout. */
export const sdkExports = (manifest: SdkManifest): readonly SdkExport[] =>
  Object.entries(manifest.exports).map(([key, source]) => {
    const declared = source.replace(/^\.\/src\//u, "./dist/").replace(/\.ts$/u, ".d.ts");
    if (declared === source) throw new Error(`Unexpected @lando/sdk export target ${source}.`);
    return { key, types: declared, source };
  });

/**
 * The standalone manifest: declarations resolve from `dist` (a type-check never walks SDK
 * sources), while `default` keeps the TypeScript sources Bun executes for plugin tests.
 * The optional TypeScript 6 peer is retained so `@lando/sdk/test` keeps its contract.
 */
export const sdkPackageJson = (
  manifest: SdkManifest,
  versions: { readonly effect: string; readonly semver: string },
): string => {
  const exports: Record<string, { readonly types: string; readonly default: string }> = {};
  for (const entry of sdkExports(manifest)) {
    exports[entry.key] = { types: entry.types, default: entry.source };
  }
  return `${JSON.stringify(
    {
      name: manifest.name,
      version: manifest.version,
      private: true,
      type: "module",
      license: "MIT",
      main: "./src/index.ts",
      types: "./dist/index.d.ts",
      exports,
      files: ["./src", "./dist", "!./dist/**/*.tsbuildinfo"],
      dependencies: { effect: versions.effect, semver: versions.semver },
      ...(manifest.peerDependencies === undefined ? {} : { peerDependencies: manifest.peerDependencies }),
      ...(manifest.peerDependenciesMeta === undefined
        ? {}
        : { peerDependenciesMeta: manifest.peerDependenciesMeta }),
    },
    null,
    2,
  )}\n`;
};

export const readSdkManifest = async (sdkDirectory: string): Promise<SdkManifest> =>
  (await Bun.file(join(sdkDirectory, "package.json")).json()) as SdkManifest;

/**
 * A declaration naming a host path could never resolve in another project. Container and
 * URL paths inside string literals are legitimate, so a drive letter must open a token and
 * a POSIX host path must point at a source file.
 */
const WINDOWS_ABSOLUTE = /(?:^|["'\s])[A-Za-z]:[\\/]/u;
const POSIX_HOST_SOURCE = /(?:^|["'\s/:])\/(?:home|Users|private|var|tmp)\/[^\s"']*\.[cm]?ts\b/u;

const assertPortableDeclaration = (file: KitContentEntry, sdkDirectory: string): void => {
  if (!file.path.endsWith(".d.ts")) return;
  const text = new TextDecoder().decode(file.bytes);
  const leaked =
    text.includes("\r") ||
    text.includes(sdkDirectory) ||
    WINDOWS_ABSOLUTE.test(text) ||
    POSIX_HOST_SOURCE.test(text);
  if (leaked)
    throw new Error(
      `The @lando/sdk declaration ${file.path} is platform-dependent (line endings or an absolute host path).`,
    );
};

const markerFile = (digest: string): string => `${JSON.stringify({ schemaVersion: 1, digest }, null, 2)}\n`;

export interface PackedSdk {
  /** Package name and version the project pins. */
  readonly name: string;
  readonly version: string;
  /** Normalized content identity used in the vendored archive's file name and marker. */
  readonly digest: string;
  readonly packageJson: string;
  readonly files: readonly KitContentEntry[];
  /** Deterministic npm-shaped archive, identical for identical sources. */
  readonly tarball: Uint8Array;
}

/**
 * Pack the SDK once: the digest covers the manifest, sources, and declarations after line
 * ending normalization. The same bytes feed the project tree and the `package/`-prefixed
 * npm tarball, so an ordinary `bun install` of the vendored file produces that package.
 */
export const packSdk = async (
  sdkDirectory: string,
  versions: { readonly effect: string; readonly semver: string },
  options: { readonly requireDeclarationReceipt?: boolean } = {},
): Promise<PackedSdk> => {
  // A workspace checkout must have run codegen; fixtures pack whatever they contain.
  if (options.requireDeclarationReceipt === true) await assertSdkDeclarationReceipt(sdkDirectory);
  const manifest = await readSdkManifest(sdkDirectory);
  const packageJson = sdkPackageJson(manifest, versions);
  const files: KitContentEntry[] = [
    { path: "package.json", bytes: normalizeLineEndings(new TextEncoder().encode(packageJson)) },
  ];
  for (const file of await sdkSourceFiles(sdkDirectory)) {
    files.push({
      path: file.path,
      bytes: normalizeLineEndings(new Uint8Array(await Bun.file(file.source).arrayBuffer())),
    });
  }
  const present = new Set(files.map((file) => file.path));
  for (const entry of sdkExports(manifest)) {
    if (!present.has(entry.types.replace(/^\.\//u, "")))
      throw new Error(`The @lando/sdk export ${entry.key} has no emitted declaration ${entry.types}.`);
  }
  for (const file of files) assertPortableDeclaration(file, sdkDirectory);
  const digest = kitContentDigest(files);
  const complete: KitContentEntry[] = [
    ...files,
    { path: SDK_MARKER_FILE, bytes: new TextEncoder().encode(markerFile(digest)) },
  ];
  const tarball = deterministicPackageTarball(new Map(complete.map((file) => [file.path, file.bytes])));
  return { name: manifest.name, version: manifest.version, digest, packageJson, files: complete, tarball };
};

/**
 * Identity of a vendored archive, recomputed from its normalized contents. The marker file
 * only records the claim; a declaration edited inside the archive changes this result.
 */
export const readTarballSdkIdentity = async (bytes: Uint8Array): Promise<string | undefined> => {
  const entries = await new Bun.Archive(bytes).files();
  const contents: KitContentEntry[] = [];
  for (const [path, file] of entries) {
    if (!path.startsWith("package/") || path === `package/${SDK_MARKER_FILE}`) continue;
    contents.push({
      path: path.slice("package/".length),
      bytes: normalizeLineEndings(new Uint8Array(await file.arrayBuffer())),
    });
  }
  if (contents.length === 0) return undefined;
  return kitContentDigest(contents);
};

/** Identity recorded inside an installed `node_modules/@lando/sdk`. */
export const readInstalledSdkDigest = async (packageDirectory: string): Promise<string | undefined> => {
  const marker = Bun.file(join(packageDirectory, SDK_MARKER_FILE));
  if (!(await marker.exists())) return undefined;
  const parsed = (await marker.json()) as { digest?: unknown };
  return typeof parsed.digest === "string" ? parsed.digest : undefined;
};

export const sha256OfFile = async (path: string): Promise<string> =>
  sha256Hex(new Uint8Array(await Bun.file(path).arrayBuffer()));
