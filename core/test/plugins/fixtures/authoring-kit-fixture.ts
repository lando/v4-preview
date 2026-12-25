import {
  SDK_MARKER_FILE,
  sdkVendorFileName,
  sdkVendorSpecifier,
} from "../../../src/plugins/authoring-kit/catalog";
import { authoringManifestPins } from "../../../src/plugins/authoring-kit/dependencies";
import {
  AUTHORING_KIT_SCHEMA_VERSION,
  type KitContentEntry,
  type KitDescriptor,
  type KitPackage,
  kitContentDigest,
  kitDigest,
} from "../../../src/plugins/authoring-kit/descriptor";
import type { AuthoringKitFile, AuthoringKitPlan } from "../../../src/plugins/authoring-kit/plan";
import type { AuthoringKitSource } from "../../../src/plugins/authoring-kit/source";
import { deterministicPackageTarball } from "../../../src/plugins/authoring-kit/tarball";

export const text = (value: string): Uint8Array => new TextEncoder().encode(value);
export const json = (value: unknown): Uint8Array => text(JSON.stringify(value));

export interface SourceKitOptions {
  readonly packages?: readonly KitPackage[];
  readonly executables?: readonly string[];
  readonly onPayload?: () => void;
  /** Replace the SDK marker so the vendored archive no longer matches its file name. */
  readonly sdkDigestOverride?: string;
  /** Extra bytes the generated SDK sources carry, to model an edited vendored archive. */
  readonly sdkSourcePatch?: Readonly<Record<string, string>>;
  /** Extra files in the Effect package, to make an install long enough to interrupt. */
  readonly bulkFiles?: number;
  /** Payload paths to leave out, to model an install that cannot finish. */
  readonly omit?: readonly string[];
}

export interface SourceKit {
  readonly source: AuthoringKitSource;
  readonly descriptor: KitDescriptor;
  readonly sdkDigest: string;
  /** `package.json` specifier a Lando-managed project pins. */
  readonly specifier: string;
}

/** The real catalog's shape: every non-platform package plus the SDK. */
const DEFAULT_PACKAGES: readonly KitPackage[] = [
  { name: "effect", version: "4.2.1" },
  { name: "@types/bun", version: "1.4.5" },
  { name: "bun-types", version: "1.4.5" },
  { name: "@types/node", version: "24.13.3" },
  { name: "undici-types", version: "7.18.2" },
  { name: "semver", version: "7.8.6" },
  { name: "@types/semver", version: "7.8.0" },
  { name: "typescript", version: "7.0.2" },
  { name: "@typescript/typescript6", version: "6.0.2" },
  { name: "@typescript/old", version: "6.0.3" },
  { name: "@lando/sdk", version: "0.0.0" },
];

/** The vendor identity is the digest of the SDK files themselves, marker excluded. */
const sdkContent = (patch: Readonly<Record<string, string>>): ReadonlyArray<KitContentEntry> => {
  const entries: KitContentEntry[] = [
    { path: "package.json", bytes: json({ name: "@lando/sdk", version: "0.0.0" }) },
    { path: "src/index.ts", bytes: text("export const ok = true;\n") },
    { path: "dist/index.d.ts", bytes: text("export declare const ok: true;\n") },
  ];
  for (const [path, content] of Object.entries(patch)) entries.push({ path, bytes: text(content) });
  return entries;
};

/**
 * A tiny in-memory kit with the same shape as the real one, so preparation behavior is
 * tested without packing a 27 MiB payload on every case.
 */
export const createSourceKit = (options: SourceKitOptions = {}): SourceKit => {
  const packages = options.packages ?? DEFAULT_PACKAGES;
  const content = sdkContent(options.sdkSourcePatch ?? {});
  const sdkDigest = kitContentDigest(content);
  const target = "linux-x64";
  const descriptor: KitDescriptor = {
    schemaVersion: AUTHORING_KIT_SCHEMA_VERSION,
    target,
    digest: kitDigest({ target, sdkDigest, packages }),
    sdkDigest,
    packages,
    executables: options.executables ?? [],
  };
  const plan: AuthoringKitPlan = {
    descriptor,
    payload: async () => {
      options.onPayload?.();
      const files: AuthoringKitFile[] = packages.flatMap((pkg) => [
        { path: `nm/${pkg.name}/package.json`, bytes: json({ name: pkg.name, version: pkg.version }) },
        ...(pkg.name === "effect"
          ? [{ path: "nm/effect/index.js", bytes: text("export const value = 1;") }]
          : []),
        ...(pkg.name === "@lando/sdk"
          ? [
              {
                path: `nm/@lando/sdk/${SDK_MARKER_FILE}`,
                bytes: json({ schemaVersion: 1, digest: sdkDigest }),
              },
            ]
          : []),
      ]);
      for (let index = 0; index < (options.bulkFiles ?? 0); index += 1)
        files.push({ path: `nm/effect/bulk/${index}.js`, bytes: text("export {};\n") });
      for (const path of options.executables ?? []) files.push({ path, bytes: text("native") });
      const tarball = deterministicPackageTarball(
        new Map([
          ...content.map((entry) => [entry.path, entry.bytes] as const),
          [SDK_MARKER_FILE, json({ schemaVersion: 1, digest: options.sdkDigestOverride ?? sdkDigest })],
        ]),
      );
      files.push({ path: `vendor/${sdkVendorFileName(sdkDigest)}`, bytes: tarball });
      const omitted = new Set(options.omit ?? []);
      return { kind: "files", files: files.filter((file) => !omitted.has(file.path)) };
    },
  };
  return {
    source: { origin: "workspace", plan },
    descriptor,
    sdkDigest,
    specifier: sdkVendorSpecifier(sdkDigest),
  };
};

export interface ManifestEdit {
  /** Direct-pin edits; `undefined` removes the pin. */
  readonly devDependencies?: Readonly<Record<string, string | undefined>>;
  /** Override-edge edits; `undefined` removes the edge. */
  readonly overrides?: Readonly<Record<string, Readonly<Record<string, string | undefined>>>>;
}

const applyEdits = (
  base: Readonly<Record<string, Readonly<Record<string, string>>>>,
  edits: Readonly<Record<string, Readonly<Record<string, string | undefined>>>> = {},
): Record<string, Record<string, string>> => {
  const next: Record<string, Record<string, string>> = {};
  for (const [owner, edges] of Object.entries(base)) next[owner] = { ...edges };
  for (const [owner, edges] of Object.entries(edits)) {
    next[owner] ??= {};
    const target = next[owner];
    if (target === undefined) continue;
    for (const [name, specifier] of Object.entries(edges)) {
      if (specifier === undefined) Reflect.deleteProperty(target, name);
      else target[name] = specifier;
    }
  }
  return next;
};

/** The `package.json` `lando create plugin` writes for this kit, with optional edits. */
export const managedPackageJson = (kit: SourceKit, edit: ManifestEdit = {}): string => {
  const pins = authoringManifestPins(kit.descriptor);
  const devDependencies: Record<string, string> = { ...pins.devDependencies };
  for (const [name, specifier] of Object.entries(edit.devDependencies ?? {})) {
    if (specifier === undefined) Reflect.deleteProperty(devDependencies, name);
    else devDependencies[name] = specifier;
  }
  const overrides = applyEdits(pins.overrides, edit.overrides);
  return JSON.stringify({
    name: "fixture",
    devDependencies,
    ...(Object.keys(overrides).length === 0 ? {} : { overrides }),
  });
};
