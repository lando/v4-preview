import { Schema } from "effect";

import { AbsolutePath, PortablePath } from "./primitives.ts";

// Managed-file primitive shapes — the declarative model `ManagedFileService`
// plans and applies against the user's working tree. A caller
// supplies one or more `ManagedFile` entries describing rendered, marked
// project files the user can adopt (settings.php, .env, a Landofile fragment);
// the service renders content, encodes structured formats, applies ownership
// markers, records a ledger, and never silently clobbers a user edit.

/**
 * Encoding of a managed file. `text`/`javascript`/`typescript` are written
 * verbatim (with a `//` ownership marker for code); `env`/`json`/`yaml`/
 * `landofile` round-trip structured content through the shared codec module.
 */
export const FileFormat = Schema.Literals([
  "text",
  "env",
  "json",
  "yaml",
  "landofile",
  "javascript",
  "typescript",
]);
export type FileFormat = typeof FileFormat.Type;

const TextContentSource = Schema.Struct({
  kind: Schema.Literal("text"),
  /** Already-rendered string, encoded as-is for the declared `format`. */
  value: Schema.String,
});

const StructuredContentSource = Schema.Struct({
  kind: Schema.Literal("structured"),
  /** JSON-like data encoded by the shared codec for `env`/`json`/`yaml`/`landofile`. */
  data: Schema.Unknown,
});

/**
 * Where a managed file's bytes come from: `text` (verbatim) or `structured`
 * (codec-encoded data).
 */
export const ContentSource = Schema.Union([TextContentSource, StructuredContentSource]);
export type ContentSource = typeof ContentSource.Type;

/**
 * One declarative managed-file entry. `mode: "file"` owns the whole file with a
 * self-describing ownership marker; `mode: "block"` owns only a fenced region
 * inside a user-owned file.
 */
export const ManagedFile = Schema.Struct({
  id: Schema.String,
  owner: Schema.String,
  path: PortablePath,
  mode: Schema.Literals(["file", "block"]),
  format: FileFormat,
  content: ContentSource,
  marker: Schema.optionalKey(Schema.String),
  perms: Schema.optionalKey(Schema.String),
  onConflict: Schema.optionalKey(Schema.Literals(["skip", "overwrite", "fail"])),
  base: Schema.optionalKey(AbsolutePath),
  ensureBlock: Schema.optionalKey(
    Schema.Struct({
      seed: Schema.optionalKey(PortablePath).annotate({
        description: "Base-relative file whose bytes start a missing target, before the block is appended.",
      }),
      notice: Schema.optionalKey(Schema.String).annotate({
        description: "One comment line placed first inside the block. It cannot contain a line break.",
      }),
      retire: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          "Remove Lando's block from the target instead of writing one, keeping every other byte and the file itself. A missing file or a file without the block is a no-op.",
      }),
    }).annotate({
      description: "Opt-in reserved-block semantics for `block` mode.",
    }),
  ).annotate({
    description:
      "Opt into Lando-maintained block semantics: appends when the fences are gone, splices in place when they moved, copies the seed for a missing target, and keeps the file's mode. Block mode only, and an overwrite never writes a backup beside the target.",
  }),
});
export type ManagedFile = typeof ManagedFile.Type;

/**
 * The per-file decision produced by `plan` and reported by `apply`: a new file
 * (`create`), an in-place rewrite (`update`), a no-op (`skip-unchanged`), a
 * pre-existing/adopted user file left alone (`skip-adopted`), or a protected
 * in-place user edit (`conflict`).
 */
export const ManagedFileAction = Schema.Literals([
  "create",
  "update",
  "skip-unchanged",
  "skip-adopted",
  "conflict",
]);
export type ManagedFileAction = typeof ManagedFileAction.Type;

/**
 * The side-effect-free output of `plan(files)`: the action the service would
 * take for each requested managed file, without touching the working tree.
 */
export const ManagedFilePlan = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      path: PortablePath,
      action: ManagedFileAction,
    }),
  ),
});
export type ManagedFilePlan = typeof ManagedFilePlan.Type;

/**
 * What `apply`/`remove` actually did: the action taken for each managed file
 * plus the backup path written when a conflict was overwritten.
 */
export const ManagedFileResult = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      path: PortablePath,
      action: ManagedFileAction,
      backup: Schema.optionalKey(PortablePath),
      seedApplied: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Whether the declared seed file's bytes were copied into this write.",
      }),
    }),
  ),
});
export type ManagedFileResult = typeof ManagedFileResult.Type;
