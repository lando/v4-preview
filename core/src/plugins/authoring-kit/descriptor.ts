import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { Schema } from "effect";

export const AUTHORING_KIT_SCHEMA_VERSION = 1;

const KitPackageSchema = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
});

/**
 * The embedded descriptor of one target's kit. It is small enough to read without
 * touching the payload, so a warm project never decompresses the archive.
 */
export const KitDescriptorSchema = Schema.Struct({
  schemaVersion: Schema.Literal(AUTHORING_KIT_SCHEMA_VERSION),
  target: Schema.String,
  /** Identity over the target, the package versions, and the SDK content. */
  digest: Schema.String,
  /** Normalized content identity of the packaged `@lando/sdk`. */
  sdkDigest: Schema.String,
  packages: Schema.Array(KitPackageSchema),
  /** Payload paths that keep a POSIX executable bit (the native TypeScript compiler). */
  executables: Schema.Array(Schema.String),
});

export type KitPackage = typeof KitPackageSchema.Type;
export type KitDescriptor = typeof KitDescriptorSchema.Type;

export const decodeKitDescriptor = (json: string): KitDescriptor =>
  Schema.decodeUnknownSync(KitDescriptorSchema)(JSON.parse(json));

export const encodeKitDescriptor = (descriptor: KitDescriptor): string =>
  `${JSON.stringify(descriptor, null, 2)}\n`;

export interface KitIdentityInput {
  readonly target: string;
  readonly sdkDigest: string;
  readonly packages: readonly KitPackage[];
}

/**
 * Deterministic across builds and hosts: it covers versions and normalized SDK content,
 * never archive bytes (gzip headers carry a timestamp).
 */
export const kitDigest = (input: KitIdentityInput): string =>
  sha256Hex(
    canonicalJson({
      schemaVersion: AUTHORING_KIT_SCHEMA_VERSION,
      target: input.target,
      sdkDigest: input.sdkDigest,
      packages: [...input.packages].sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      ),
    }),
  );

export interface KitContentEntry {
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** Content identity of a normalized file tree, independent of timestamps and order. */
export const kitContentDigest = (entries: readonly KitContentEntry[]): string =>
  sha256Hex(
    [...entries]
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
      .map((entry) => `${entry.path}\0${sha256Hex(entry.bytes)}\n`)
      .join(""),
  );
