import { mapFailures } from "@lando/sdk/command-result";
// `ManagedFileService`: the single chokepoint for Lando-owned writes into
// the user's working tree. It renders + encodes content, applies an ownership
// marker (`file` mode) or a fenced region (`block` mode), records a durable
// ledger, detects drift/adoption, and refuses to silently clobber a user edit.
//
// The decision algorithm and marker handling are backend-agnostic: the service
// is built over a `ManagedFileBackend` so the real disk-backed `Live` layer and
// the in-memory `TestManagedFileStore` share one implementation. The ledger uses
// a `StateStore` bucket (not a bespoke registry/lock/quarantine), and the paths
// primitive owns the location of managed-files/ledger.json.

import { mkdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { isPathWithin, makeLandoPaths, resolveLandoRoots } from "@lando/paths";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { sha256Hex } from "@lando/sdk/digest";
import { ManagedFileError, StateStoreError } from "@lando/sdk/errors";
import {
  ManagedFileConflictDetectedEvent,
  ManagedFileSkippedEvent,
  PostManagedFileWriteEvent,
  PreManagedFileWriteEvent,
} from "@lando/sdk/events";
import type {
  AbsolutePath,
  FileFormat,
  ManagedFile,
  ManagedFileAction,
  ManagedFileInfo,
  ManagedFilePlan,
  ManagedFileResult,
  PortablePath,
} from "@lando/sdk/schema";
import {
  EventService,
  type LandoEvent,
  type ManagedFileApplyOptions,
  type ManagedFileSelector,
  ManagedFileService,
  PathsService,
} from "@lando/sdk/services";
import { AtomicCommitAborted, writeFileAtomicScoped } from "@lando/state-store/atomic";
import { findRealpathAncestor } from "@lando/state-store/paths";
import { type PrivateFileAccess, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { ByteSize, Clock, Context, DateTime, Effect, Layer, Option } from "effect";
import { type ManagedFileOperation, encode as encodeFormat } from "./codecs.ts";
import {
  LEDGER_VERSION,
  type LedgerEntry,
  LedgerStateSchema,
  ledgerTransitions,
  planLedgerStateWrite,
  planLedgerWrite,
} from "./ledger.ts";
import {
  appendBlock,
  canCarryFileMarker,
  commentPrefix,
  composeBlock,
  composeFileContent,
  containsBlockFence,
  findBlock,
  hasFileMarker,
  insertBlock,
  locateBlockSpan,
  normalizeBlockText,
  removeBlock,
  replaceBlock,
  spliceBlock,
  stripFileMarker,
} from "./marker.ts";

export type { LedgerEntry, LedgerState } from "./ledger.ts";

// ----- Backend seam (disk vs in-memory) -----------------------------------

/** Commit-time precondition for a guarded write. */
export type CommitGuard = {
  /** Resolved base the relative path must still stay inside. */
  readonly base: string;
  /** Relative path re-resolved for containment at commit. */
  readonly relPath: string;
} & (
  | { readonly observed: string | null; readonly createOnly?: never }
  | { readonly observed: null; readonly createOnly: true }
);

/**
 * The IO + ledger seam the service is built over. The disk `Live` backend and
 * the in-memory test backend implement it so the decision algorithm is shared.
 */
export interface ManagedFileBackend {
  /** Resolve the effective base (app root); `undefined` uses the backend default. */
  readonly resolveBase: (
    base: string | undefined,
    operation: ManagedFileOperation,
  ) => Effect.Effect<string, ManagedFileError>;
  /** Join + realpath-contain `relPath` under `base`; reject escapes with `reason:"path"`. */
  readonly resolveTarget: (
    base: string,
    relPath: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<string, ManagedFileError>;
  /** Read file content, or `null` when absent. */
  readonly readMaybe: (
    abs: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<string | null, ManagedFileError>;
  /**
   * Read content for an ensured-block decision, or `null` when absent. Bytes that
   * are not valid UTF-8 fail with `reason: "decode"` instead of being replaced.
   */
  readonly readRawMaybe: (
    abs: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<string | null, ManagedFileError>;
  /** Current POSIX permission bits of an existing file, or `undefined` when absent. */
  readonly modeOf: (
    abs: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<number | undefined, ManagedFileError>;
  /**
   * Atomic, interrupt-safe write; `mode` pins exact POSIX perms (e.g. `0o600`
   * backups). A `guard` revalidates containment after staging and checks the
   * target at publication; `stale` means the precondition failed and nothing was committed.
   */
  readonly writeAtomic: (
    abs: string,
    content: string,
    operation: ManagedFileOperation,
    mode?: number,
    guard?: CommitGuard,
  ) => Effect.Effect<"committed" | "stale", ManagedFileError>;
  /** Delete a file (no-op when absent). */
  readonly removeFile: (
    abs: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<void, ManagedFileError>;
  /** Side-effect-free ledger read (plan paths; never quarantines). */
  readonly peekLedger: (
    operation: ManagedFileOperation,
    base?: string,
  ) => Effect.Effect<ReadonlyArray<LedgerEntry>, ManagedFileError>;
  /** Locked read-modify-write of the ledger. */
  readonly mutateLedger: <A>(
    operation: ManagedFileOperation,
    f: (
      entries: ReadonlyArray<LedgerEntry>,
    ) => Effect.Effect<readonly [A, ReadonlyArray<LedgerEntry>], ManagedFileError>,
    base?: string,
  ) => Effect.Effect<A, ManagedFileError>;
}

// ----- Event seam (redact -> publish) -------------------------------------

/**
 * The redacted-event seam the service publishes its `ManagedFile` lifecycle
 * scope through. `redactText` masks secret values out of every free-string
 * payload field BEFORE construction; `publish` forwards the content-free event
 * to the `EventService` (failures swallowed — events are observational only).
 * Both deps live in the `Live` layer closure so the frozen SDK tag is unwidened.
 */
export interface ManagedFileEvents {
  readonly redactText: (text: string) => string;
  readonly publish: (event: LandoEvent) => Effect.Effect<void>;
}

const noopManagedFileEvents: ManagedFileEvents = {
  redactText: (text) => text,
  publish: () => Effect.void,
};

type ManagedFileEventKind =
  | "pre-managed-file-write"
  | "post-managed-file-write"
  | "managed-file-conflict-detected"
  | "managed-file-skipped";

const remediationForReason = (reason: ManagedFileError["reason"]): string => {
  switch (reason) {
    case "io":
      return "Check path permissions and free disk space, then retry the managed-file operation.";
    case "decode":
      return "Fix the on-disk file so it parses as the declared format, then retry.";
    case "conflict":
      return "Resolve the in-place edit or pass overwrite after reviewing the conflict.";
    case "path":
      return "Managed-file paths must stay inside the resolved base (app root).";
    case "format":
      return "Use a supported format or correct the structured content for this codec.";
  }
};

const fail = (
  reason: ManagedFileError["reason"],
  operation: ManagedFileOperation,
  detail: { readonly path?: string; readonly remediation?: string; readonly cause?: unknown } = {},
): Effect.Effect<never, ManagedFileError> =>
  Effect.fail(
    new ManagedFileError({
      reason,
      operation,
      ...detail,
      remediation: detail.remediation ?? remediationForReason(reason),
    }),
  );

const storeAwareManagedFileError = (
  operation: ManagedFileOperation,
  cause: unknown,
  detail: { readonly path?: string } = {},
): ManagedFileError => {
  if (cause instanceof StateStoreError && cause.reason === "newer-version") {
    return new ManagedFileError({
      reason: "io",
      operation,
      ...detail,
      ...(cause.path === undefined ? {} : { path: detail.path ?? cause.path }),
      cause,
      remediation: cause.remediation,
    });
  }
  return new ManagedFileError({
    reason: "io",
    operation,
    ...detail,
    cause,
    remediation: remediationForReason("io"),
  });
};

const isManagedFileError = (cause: unknown): cause is ManagedFileError =>
  typeof cause === "object" &&
  cause !== null &&
  "_tag" in cause &&
  (cause as { readonly _tag?: unknown })._tag === "ManagedFileError";

// ----- Content rendering --------------------------------------------------

const renderBody = (
  mf: ManagedFile,
  operation: ManagedFileOperation,
): Effect.Effect<string, ManagedFileError> => {
  const content = mf.content;
  switch (content.kind) {
    case "text":
      return Effect.succeed(content.value);
    case "structured":
      return encodeFormat(mf.format, content.data, { operation });
    case "template":
    case "inline":
      // Template/inline rendering uses `TemplateRenderer` once those content kinds
      // have callers; until then use `text` or `structured` content.
      return fail("format", operation, {
        path: mf.path,
        remediation: `\`${content.kind}\` content rendering is wired with its consumer; use \`text\` or \`structured\` content for now.`,
      });
  }
};

// ----- Decision algorithm -------------------------------------------------

interface Decision {
  readonly action: ManagedFileResult["entries"][number]["action"];
  readonly relPath: string;
  readonly abs: string;
  /** Full file content to write (apply only). */
  readonly write?: string;
  /** Ledger entry to upsert (apply only). */
  readonly ledgerNext?: LedgerEntry | undefined;
  /** Prior content to back up + relative backup path (overwrite only). */
  readonly backup?: { readonly content: string; readonly path: string };
  /** When set, apply must fail with this conflict error. */
  readonly failConflict?: boolean;
  /** Replacement remediation when a conflict must fail (malformed fences). */
  readonly failRemediation?: string;
  /** Whether the seed file's bytes were copied into this decision's write. */
  readonly seedApplied?: boolean;
  /**
   * Bytes the decision was computed from, for the ensured-block compare-and-swap
   * that re-reads the target immediately before its atomic write.
   */
  readonly ensure?: { readonly observed: string | null };
}

interface PreparedDecision {
  readonly mf: ManagedFile;
  readonly decision: Decision;
}

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const buildEntry = Effect.fnUntraced(function* (
  mf: ManagedFile,
  relPath: string,
  marker: string,
  lastWrittenChecksum: string,
  sourceHash: string,
  operation: "create" | "manage" | "detect-adoption",
  existing: LedgerEntry | undefined,
  backup?: string,
): Effect.fn.Return<LedgerEntry | undefined, ManagedFileError> {
  const timestamp = yield* nowIso;
  return yield* planLedgerWrite(
    {
      operation,
      body: {
        id: mf.id,
        owner: mf.owner,
        path: relPath,
        mode: mf.mode,
        format: mf.format,
        marker,
        lastWrittenChecksum,
        sourceHash,
        ...(mf.base === undefined ? {} : { base: mf.base }),
        ...(backup === undefined ? {} : { backup }),
        createdAt: existing?.createdAt ?? timestamp,
        updatedAt: timestamp,
      },
    },
    existing,
  );
});

const resolveConflict = (mf: ManagedFile, force: boolean): "overwrite" | "skip" | "fail" => {
  const policy = mf.onConflict ?? "skip";
  if (force || policy === "overwrite") return "overwrite";
  return policy === "fail" ? "fail" : "skip";
};

const sameLedgerTarget = (
  entry: Pick<LedgerEntry, "path" | "base">,
  target: Pick<LedgerEntry, "path" | "base">,
  defaultBase?: string,
): boolean => entry.path === target.path && (entry.base ?? defaultBase) === (target.base ?? defaultBase);

const decideFile = (
  mf: ManagedFile,
  relPath: string,
  abs: string,
  marker: string,
  disk: string | null,
  entry: LedgerEntry | undefined,
  operation: ManagedFileOperation,
  force: boolean,
): Effect.Effect<Decision, ManagedFileError> =>
  renderBody(mf, operation).pipe(
    Effect.flatMap(
      Effect.fnUntraced(function* (body: string): Effect.fn.Return<Decision, ManagedFileError> {
        const sourceHash = sha256Hex(body);
        const desiredFile = composeFileContent(mf.format, marker, body);
        const desiredChecksum = sha256Hex(desiredFile);

        if (disk === null) {
          return {
            action: "create",
            relPath,
            abs,
            write: desiredFile,
            ledgerNext: yield* buildEntry(mf, relPath, marker, desiredChecksum, sourceHash, "create", entry),
          };
        }
        if (ledgerTransitions.step("manage", entry?.state ?? "absent")._tag === "Settled")
          return { action: "skip-adopted", relPath, abs };

        const markerPresent = hasFileMarker(mf.format, disk, marker);
        if (!markerPresent) {
          if (entry?.state === "managed" && !canCarryFileMarker(mf.format, disk)) {
            const currentChecksum = sha256Hex(disk);
            if (currentChecksum === entry.lastWrittenChecksum) {
              if (desiredChecksum === currentChecksum) {
                return {
                  action: "skip-unchanged",
                  relPath,
                  abs,
                  ledgerNext: yield* buildEntry(
                    mf,
                    relPath,
                    marker,
                    currentChecksum,
                    sourceHash,
                    "manage",
                    entry,
                  ),
                };
              }
              return {
                action: "update",
                relPath,
                abs,
                write: desiredFile,
                ledgerNext: yield* buildEntry(
                  mf,
                  relPath,
                  marker,
                  desiredChecksum,
                  sourceHash,
                  "manage",
                  entry,
                ),
              };
            }
            const mode = resolveConflict(mf, force);
            if (mode === "overwrite") {
              return {
                action: "update",
                relPath,
                abs,
                write: desiredFile,
                ledgerNext: yield* buildEntry(
                  mf,
                  relPath,
                  marker,
                  desiredChecksum,
                  sourceHash,
                  "manage",
                  entry,
                ),
                backup: { content: disk, path: `${relPath}.lando-backup-${yield* Clock.currentTimeMillis}` },
              };
            }
            return { action: "conflict", relPath, abs, failConflict: mode === "fail" };
          }
          // Pre-existing user file, or a previously managed file whose marker was removed.
          const action: Decision["action"] = entry ? "adopt-detected" : "skip-adopted";
          return {
            action,
            relPath,
            abs,
            ledgerNext: yield* buildEntry(
              mf,
              relPath,
              marker,
              sha256Hex(disk),
              sourceHash,
              "detect-adoption",
              entry,
            ),
          };
        }

        const currentChecksum = sha256Hex(disk);
        const baseline = entry?.lastWrittenChecksum;
        if (desiredChecksum === currentChecksum) {
          return {
            action: "skip-unchanged",
            relPath,
            abs,
            ledgerNext: yield* buildEntry(mf, relPath, marker, currentChecksum, sourceHash, "manage", entry),
          };
        }
        if (baseline === undefined || currentChecksum !== baseline) {
          const mode = resolveConflict(mf, force);
          if (mode === "overwrite") {
            return {
              action: "update",
              relPath,
              abs,
              write: desiredFile,
              ledgerNext: yield* buildEntry(
                mf,
                relPath,
                marker,
                desiredChecksum,
                sourceHash,
                "manage",
                entry,
              ),
              backup: { content: disk, path: `${relPath}.lando-backup-${yield* Clock.currentTimeMillis}` },
            };
          }
          return { action: "conflict", relPath, abs, failConflict: mode === "fail" };
        }
        return {
          action: "update",
          relPath,
          abs,
          write: desiredFile,
          ledgerNext: yield* buildEntry(mf, relPath, marker, desiredChecksum, sourceHash, "manage", entry),
        };
      }),
    ),
  );

const decideBlock = (
  mf: ManagedFile,
  relPath: string,
  abs: string,
  marker: string,
  disk: string | null,
  entry: LedgerEntry | undefined,
  operation: ManagedFileOperation,
  force: boolean,
): Effect.Effect<Decision, ManagedFileError> => {
  const prefix = commentPrefix(mf.format);
  if (prefix === null) {
    return fail("format", operation, {
      path: mf.path,
      remediation: "`block` mode needs a comment-capable format; use `file` mode for JSON.",
    });
  }
  return renderBody(mf, operation).pipe(
    Effect.flatMap(
      Effect.fnUntraced(function* (body: string): Effect.fn.Return<Decision, ManagedFileError> {
        const sourceHash = sha256Hex(body);
        const desiredBlock = composeBlock(prefix, marker, body);
        const desiredSliceHash = sha256Hex(desiredBlock);
        const location =
          disk === null
            ? { found: false, slice: "", before: "", after: "" }
            : findBlock(prefix, marker, disk);

        if (disk === null) {
          const newContent = insertBlock(disk, desiredBlock);
          return {
            action: "create",
            relPath,
            abs,
            write: newContent,
            ledgerNext: yield* buildEntry(mf, relPath, marker, desiredSliceHash, sourceHash, "create", entry),
          };
        }
        if (ledgerTransitions.step("manage", entry?.state ?? "absent")._tag === "Settled")
          return { action: "skip-adopted", relPath, abs };

        if (!location.found) {
          if (entry) {
            // Previously managed, fence removed by the user -> adopted.
            return {
              action: "adopt-detected",
              relPath,
              abs,
              ledgerNext: yield* buildEntry(
                mf,
                relPath,
                marker,
                entry.lastWrittenChecksum,
                sourceHash,
                "detect-adoption",
                entry,
              ),
            };
          }
          return {
            action: "skip-adopted",
            relPath,
            abs,
            ledgerNext: yield* buildEntry(
              mf,
              relPath,
              marker,
              sha256Hex(disk),
              sourceHash,
              "detect-adoption",
              entry,
            ),
          };
        }

        const currentSliceHash = sha256Hex(location.slice);
        const baseline = entry?.lastWrittenChecksum;
        if (desiredSliceHash === currentSliceHash) {
          return {
            action: "skip-unchanged",
            relPath,
            abs,
            ledgerNext: yield* buildEntry(mf, relPath, marker, currentSliceHash, sourceHash, "manage", entry),
          };
        }
        if (baseline === undefined || currentSliceHash !== baseline) {
          const mode = resolveConflict(mf, force);
          if (mode === "overwrite") {
            return {
              action: "update",
              relPath,
              abs,
              write: replaceBlock(location, desiredBlock),
              ledgerNext: yield* buildEntry(
                mf,
                relPath,
                marker,
                desiredSliceHash,
                sourceHash,
                "manage",
                entry,
              ),
              backup: {
                content: location.slice,
                path: `${relPath}.lando-backup-${yield* Clock.currentTimeMillis}`,
              },
            };
          }
          return { action: "conflict", relPath, abs, failConflict: mode === "fail" };
        }
        return {
          action: "update",
          relPath,
          abs,
          write: replaceBlock(location, desiredBlock),
          ledgerNext: yield* buildEntry(mf, relPath, marker, desiredSliceHash, sourceHash, "manage", entry),
        };
      }),
    ),
  );
};

/**
 * Retire Lando's block: remove the fenced region and the single separator line an
 * append inserted before it, keeping every other byte. The file stays, even empty.
 */
const retireEnsuredBlock = (
  prefix: string,
  marker: string,
  mf: ManagedFile,
  abs: string,
  relPath: string,
  disk: string | null,
): Effect.Effect<Decision, ManagedFileError> => {
  const skipped = Effect.succeed<Decision>({ action: "skip-unchanged", relPath, abs });
  if (disk === null) return skipped;
  const span = locateBlockSpan(prefix, marker, disk);
  if (span.kind === "malformed")
    return Effect.succeed({
      action: "conflict",
      relPath,
      abs,
      failConflict: true,
      failRemediation: `The Lando block markers in ${relPath} are incomplete or duplicated. Delete the marker lines and any leftover lines of the old block, then run the command again; Lando appends a fresh block.`,
    });
  if (span.kind === "absent") return skipped;
  const before = disk.slice(0, span.start);
  const after = disk.slice(span.end);
  // An append inserts one empty line before the block; take it back so the
  // append-then-retire round trip restores the original bytes.
  const kept = before.endsWith("\n\n") ? before.slice(0, -1) : before;
  const write = `${kept}${after}`;
  return write === disk
    ? skipped
    : Effect.succeed({ action: "update", relPath, abs, write, ensure: { observed: disk } });
};

const decideEnsuredBlock = (
  backend: ManagedFileBackend,
  mf: ManagedFile,
  ensureBlock: NonNullable<ManagedFile["ensureBlock"]>,
  abs: string,
  marker: string,
  base: string,
  disk: string | null,
  operation: ManagedFileOperation,
): Effect.Effect<Decision, ManagedFileError> => {
  const relPath = mf.path;
  const prefix = commentPrefix(mf.format);
  if (prefix === null) {
    return fail("format", operation, {
      path: mf.path,
      remediation: "`block` mode needs a comment-capable format; use `file` mode for JSON.",
    });
  }
  if (ensureBlock.retire === true) return retireEnsuredBlock(prefix, marker, mf, abs, relPath, disk);
  const notice = ensureBlock.notice;
  if (notice !== undefined && /[\r\n]/u.test(notice)) {
    return fail("format", operation, {
      path: mf.path,
      remediation: "The block notice must be one comment line without a line break.",
    });
  }
  return renderBody(mf, operation).pipe(
    Effect.flatMap(
      Effect.fnUntraced(function* (body: string): Effect.fn.Return<Decision, ManagedFileError> {
        const blockBody = notice === undefined ? body : `${prefix} ${notice}\n${body}`;
        const desiredBlock = composeBlock(prefix, marker, blockBody);
        if (disk === null) {
          const seed = yield* readSeed(backend, base, ensureBlock.seed, operation);
          if (seed !== undefined && containsBlockFence(prefix, marker, seed)) {
            const seedPath = ensureBlock.seed ?? relPath;
            return yield* fail("conflict", operation, {
              path: seedPath,
              remediation: `The seed file ${seedPath} contains a Lando block fence. Remove the lando:${marker} marker lines from ${seedPath}, then run the command again.`,
            });
          }
          return {
            action: "create",
            relPath,
            abs,
            write: appendBlock(seed ?? "", desiredBlock),
            ensure: { observed: null },
            ...(seed === undefined ? {} : { seedApplied: true }),
          };
        }

        const span = locateBlockSpan(prefix, marker, disk);
        if (span.kind === "malformed") {
          return {
            action: "conflict",
            relPath,
            abs,
            failConflict: true,
            failRemediation: `The Lando block markers in ${relPath} are incomplete or duplicated. Delete the marker lines and any leftover lines of the old block, then run the command again; Lando appends a fresh block.`,
          };
        }
        if (span.kind === "absent")
          return {
            action: "update",
            relPath,
            abs,
            write: appendBlock(disk, desiredBlock),
            ensure: { observed: disk },
          };
        if (normalizeBlockText(span.text) === normalizeBlockText(desiredBlock))
          return { action: "skip-unchanged", relPath, abs };
        return {
          action: "update",
          relPath,
          abs,
          write: spliceBlock(disk, span, desiredBlock),
          ensure: { observed: disk },
        };
      }),
    ),
  );
};

const readSeed = (
  backend: ManagedFileBackend,
  base: string,
  seed: string | undefined,
  operation: ManagedFileOperation,
): Effect.Effect<string | undefined, ManagedFileError> =>
  seed === undefined
    ? Effect.succeed(undefined)
    : backend.resolveTarget(base, seed, operation).pipe(
        Effect.flatMap((seedAbs) => backend.readRawMaybe(seedAbs, operation)),
        Effect.map((content) => (content === null || content === "" ? undefined : content)),
      );

const decideOne = Effect.fnUntraced(function* (
  backend: ManagedFileBackend,
  mf: ManagedFile,
  entries: ReadonlyArray<LedgerEntry>,
  operation: ManagedFileOperation,
  force: boolean,
  pendingDisk?: ReadonlyMap<string, string | null>,
  defaultBase?: string,
): Effect.fn.Return<Decision, ManagedFileError> {
  if (mf.mode === "keys") {
    return yield* fail("format", operation, {
      path: mf.path,
      remediation: "`keys`-mode structured merge is not supported; use `file` or `block`.",
    });
  }
  const marker = mf.marker ?? mf.id;
  const base = yield* backend.resolveBase(mf.base ?? defaultBase, operation);
  const abs = yield* backend.resolveTarget(base, mf.path, operation);
  const ensureBlock = mf.mode === "block" ? mf.ensureBlock : undefined;
  const disk = pendingDisk?.has(abs)
    ? (pendingDisk.get(abs) ?? null)
    : yield* ensureBlock !== undefined
        ? backend.readRawMaybe(abs, operation)
        : backend.readMaybe(abs, operation);
  // An ensured block is ledger-free: its decision depends only on the file bytes
  // and the desired block, so it neither reads nor writes an entry.
  const entry =
    ensureBlock === undefined
      ? entries.find((candidate) => sameLedgerTarget(candidate, mf, defaultBase))
      : undefined;
  const decision =
    mf.mode === "file"
      ? decideFile(mf, mf.path, abs, marker, disk, entry, operation, force)
      : ensureBlock !== undefined
        ? decideEnsuredBlock(backend, mf, ensureBlock, abs, marker, base, disk, operation)
        : decideBlock(mf, mf.path, abs, marker, disk, entry, operation, force);
  return yield* decision;
});

// ----- Service factory ----------------------------------------------------

const upsertEntry = (
  entries: ReadonlyArray<LedgerEntry>,
  next: LedgerEntry,
  defaultBase?: string,
): ReadonlyArray<LedgerEntry> => [
  ...entries.filter((entry) => !sameLedgerTarget(entry, next, defaultBase)),
  next,
];

const matchesRemoveSelector = (
  entry: LedgerEntry,
  selector: ManagedFileSelector,
  defaultBase?: string,
): boolean =>
  entry.state === "managed" &&
  (selector.owner === undefined || entry.owner === selector.owner) &&
  (selector.id === undefined || entry.id === selector.id) &&
  (selector.path === undefined || entry.path === selector.path) &&
  (selector.base === undefined
    ? selector.path === undefined || (entry.base ?? defaultBase) === defaultBase
    : (entry.base ?? defaultBase) === selector.base);

const eventSummary = (mf: ManagedFile, decision: Decision, kind: ManagedFileEventKind): string => {
  const bytes =
    decision.write !== undefined
      ? ` (${ByteSize.format(ByteSize.bytes(Buffer.byteLength(decision.write, "utf8")))})`
      : "";
  const backedUp = decision.backup
    ? kind === "post-managed-file-write"
      ? " [prior content backed up]"
      : " [prior content will be backed up]"
    : "";
  return `${decision.action} ${mf.mode}/${mf.format}${bytes}${backedUp}`;
};

const makeLifecycleEvent = (
  kind: ManagedFileEventKind,
  fields: {
    readonly path: PortablePath;
    readonly owner: string;
    readonly action: ManagedFileAction;
    readonly summary: string;
  },
  timestamp: DateTime.Utc,
): LandoEvent => {
  const payload = { eventName: kind, ...fields, timestamp } as const;
  switch (kind) {
    case "pre-managed-file-write":
      return PreManagedFileWriteEvent.make({ ...payload, eventName: "pre-managed-file-write" });
    case "post-managed-file-write":
      return PostManagedFileWriteEvent.make({ ...payload, eventName: "post-managed-file-write" });
    case "managed-file-conflict-detected":
      return ManagedFileConflictDetectedEvent.make({
        ...payload,
        eventName: "managed-file-conflict-detected",
      });
    case "managed-file-skipped":
      return ManagedFileSkippedEvent.make({ ...payload, eventName: "managed-file-skipped" });
  }
};

export class ManagedFileServiceFactory extends Context.Service<
  ManagedFileServiceFactory,
  {
    readonly forBase: (
      base: string,
    ) => Effect.Effect<Context.Service.Shape<typeof ManagedFileService>, ManagedFileError>;
  }
>()("@lando/managed-file/ManagedFileServiceFactory") {}

export const makeManagedFileService = (
  backend: ManagedFileBackend,
  events: ManagedFileEvents = noopManagedFileEvents,
  scope: { readonly defaultBase?: string; readonly ledgerBase?: string } = {},
): Effect.Effect<Context.Service.Shape<typeof ManagedFileService>> =>
  Effect.sync(() => {
    const publishLifecycle = (
      kind: ManagedFileEventKind,
      mf: ManagedFile,
      decision: Decision,
    ): Effect.Effect<void> =>
      DateTime.now.pipe(
        Effect.flatMap((timestamp) =>
          events.publish(
            makeLifecycleEvent(
              kind,
              {
                path: events.redactText(decision.relPath) as PortablePath,
                owner: events.redactText(mf.owner),
                action: decision.action,
                summary: events.redactText(eventSummary(mf, decision, kind)),
              },
              timestamp,
            ),
          ),
        ),
      );
    const ledgerFree = (files: ReadonlyArray<ManagedFile>): boolean =>
      files.every((mf) => mf.mode === "block" && mf.ensureBlock !== undefined);

    const plan = Effect.fn("ManagedFileService.plan")(
      (files: ReadonlyArray<ManagedFile>): Effect.Effect<ManagedFilePlan, ManagedFileError> =>
        (ledgerFree(files)
          ? Effect.succeed<ReadonlyArray<LedgerEntry>>([])
          : backend.peekLedger("plan", scope.ledgerBase)
        ).pipe(
          Effect.flatMap((initial) =>
            Effect.gen(function* () {
              let entries = initial;
              const pendingDisk = new Map<string, string | null>();
              const results: Array<ManagedFilePlan["entries"][number]> = [];
              for (const mf of files) {
                const decision = yield* decideOne(
                  backend,
                  mf,
                  entries,
                  "plan",
                  false,
                  pendingDisk,
                  scope.defaultBase,
                );
                if (decision.ledgerNext)
                  entries = upsertEntry(entries, decision.ledgerNext, scope.defaultBase);
                if (decision.write !== undefined) pendingDisk.set(decision.abs, decision.write);
                results.push({
                  id: mf.id,
                  path: decision.relPath as PortablePath,
                  action: decision.action,
                });
              }
              return { entries: results };
            }),
          ),
        ),
    );

    const applyDecisions =
      (files: ReadonlyArray<ManagedFile>, opts: ManagedFileApplyOptions | undefined) =>
      (initial: ReadonlyArray<LedgerEntry>) =>
        Effect.gen(function* () {
          let entries = initial;
          const pendingDisk = new Map<string, string | null>();
          const prepared: Array<PreparedDecision> = [];
          for (const mf of files) {
            const decision = yield* decideOne(
              backend,
              mf,
              entries,
              "apply",
              opts?.force ?? false,
              pendingDisk,
              scope.defaultBase,
            );
            if (decision.failConflict) {
              yield* publishLifecycle("managed-file-conflict-detected", mf, decision);
              return yield* fail("conflict", "apply", {
                path: decision.relPath,
                remediation:
                  decision.failRemediation ??
                  "The managed file was edited in place; resolve the conflict or pass `force` to overwrite.",
              });
            }
            if (decision.ledgerNext) {
              entries = upsertEntry(
                entries,
                decision.backup
                  ? { ...decision.ledgerNext, backup: decision.backup.path }
                  : decision.ledgerNext,
                scope.defaultBase,
              );
            }
            if (decision.write !== undefined) pendingDisk.set(decision.abs, decision.write);
            prepared.push({ mf, decision });
          }
          const results: Array<ManagedFileResult["entries"][number]> = [];
          const record = (mf: ManagedFile, decision: Decision) => {
            const backup = decision.backup?.path as PortablePath | undefined;
            results.push({
              id: mf.id,
              path: decision.relPath as PortablePath,
              action: decision.action,
              ...(backup === undefined ? {} : { backup }),
              ...(decision.seedApplied === true ? { seedApplied: true } : {}),
            });
          };
          for (const preparedEntry of prepared) {
            const { mf } = preparedEntry;
            let decision = preparedEntry.decision;
            if (decision.backup) yield* publishLifecycle("managed-file-conflict-detected", mf, decision);
            if (decision.write === undefined) {
              record(mf, decision);
              if (
                decision.action === "skip-unchanged" ||
                decision.action === "skip-adopted" ||
                decision.action === "adopt-detected"
              ) {
                yield* publishLifecycle("managed-file-skipped", mf, decision);
              } else if (decision.action === "conflict") {
                yield* publishLifecycle("managed-file-conflict-detected", mf, decision);
              }
              continue;
            }
            yield* publishLifecycle("pre-managed-file-write", mf, decision);
            if (decision.backup) {
              const backupAbs = yield* backend.resolveTarget(
                yield* backend.resolveBase(mf.base ?? scope.defaultBase, "apply"),
                decision.backup.path,
                "apply",
              );
              yield* backend.writeAtomic(backupAbs, decision.backup.content, "apply", 0o600);
            }
            const write = decision.write;
            if (write === undefined) continue;
            const base = yield* backend.resolveBase(mf.base ?? scope.defaultBase, "apply");
            // An ensured block keeps the mode of the file it edits; a new file takes the default.
            const mode =
              decision.ensure === undefined ? undefined : yield* backend.modeOf(decision.abs, "apply");
            const createOnly = decision.action === "create" && decision.ensure === undefined;
            if (decision.ensure !== undefined || createOnly) {
              const committed = yield* backend.writeAtomic(decision.abs, write, "apply", mode, {
                ...(createOnly
                  ? { observed: null, createOnly: true }
                  : { observed: decision.ensure?.observed ?? null }),
                base,
                relPath: mf.path,
              });
              if (committed === "stale") {
                const changed = (current: Decision) => {
                  const remediation = `${current.relPath} changed while Lando was updating it; run the command again.`;
                  return publishLifecycle("managed-file-conflict-detected", mf, current).pipe(
                    Effect.andThen(fail("conflict", "apply", { path: current.relPath, remediation })),
                  );
                };
                if (createOnly) return yield* changed(decision);
                const fresh = yield* backend.readRawMaybe(decision.abs, "apply");
                const retried = yield* decideOne(
                  backend,
                  mf,
                  entries,
                  "apply",
                  false,
                  new Map([[decision.abs, fresh]]),
                  scope.defaultBase,
                );
                if (retried.failConflict) return yield* changed(retried);
                if (retried.write === undefined) {
                  record(mf, retried);
                  yield* publishLifecycle("managed-file-skipped", mf, retried);
                  continue;
                }
                decision = retried;
                pendingDisk.set(decision.abs, retried.write);
                const retryMode = yield* backend.modeOf(decision.abs, "apply");
                const second = yield* backend.writeAtomic(decision.abs, retried.write, "apply", retryMode, {
                  observed: retried.ensure?.observed ?? fresh,
                  base,
                  relPath: mf.path,
                });
                if (second === "stale") return yield* changed(retried);
              }
            } else {
              yield* backend.writeAtomic(decision.abs, write, "apply", mode);
            }
            record(mf, decision);
            yield* publishLifecycle("post-managed-file-write", mf, decision);
          }
          return [{ entries: results }, entries] as const;
        });

    const apply = Effect.fn("ManagedFileService.apply")(
      (
        files: ReadonlyArray<ManagedFile>,
        opts?: ManagedFileApplyOptions,
      ): Effect.Effect<ManagedFileResult, ManagedFileError> =>
        ledgerFree(files)
          ? Effect.map(applyDecisions(files, opts)([]), ([result]) => result)
          : backend.mutateLedger("apply", applyDecisions(files, opts), scope.ledgerBase),
    );

    const remove = Effect.fn("ManagedFileService.remove")(
      (selector: ManagedFileSelector): Effect.Effect<ManagedFileResult, ManagedFileError> =>
        backend.mutateLedger(
          "remove",
          (entries) =>
            Effect.gen(function* () {
              const matches = entries.filter((entry) =>
                matchesRemoveSelector(entry, selector, scope.defaultBase),
              );
              const results: Array<ManagedFileResult["entries"][number]> = [];
              let next = entries;
              for (const entry of matches) {
                const base = yield* backend.resolveBase(entry.base ?? scope.defaultBase, "remove");
                const abs = yield* backend.resolveTarget(base, entry.path, "remove");
                const disk = yield* backend.readMaybe(abs, "remove");
                let action: ManagedFileAction = "update";
                if (entry.mode === "block") {
                  if (disk !== null) {
                    const prefix = commentPrefix(entry.format) ?? "#";
                    const location = findBlock(prefix, entry.marker, disk);
                    if (!location.found) action = "adopt-detected";
                    else if (sha256Hex(location.slice) !== entry.lastWrittenChecksum) action = "conflict";
                    else yield* backend.writeAtomic(abs, removeBlock(location), "remove");
                  }
                } else if (disk === null) {
                  action = "update";
                } else if (
                  canCarryFileMarker(entry.format, disk) &&
                  !hasFileMarker(entry.format, disk, entry.marker)
                ) {
                  action = "adopt-detected";
                } else if (sha256Hex(disk) !== entry.lastWrittenChecksum) {
                  action = "conflict";
                } else {
                  yield* backend.removeFile(abs, "remove");
                }
                if (action !== "conflict") {
                  // The removal edge only advances a present entry to absent, or fails.
                  yield* planLedgerWrite({ operation: "remove" }, entry);
                  next = next.filter((candidate) => !sameLedgerTarget(candidate, entry, scope.defaultBase));
                }
                results.push({ id: entry.id, path: entry.path as PortablePath, action });
              }
              return [{ entries: results }, next] as const;
            }),
          scope.ledgerBase,
        ),
    );

    const status: Effect.Effect<ReadonlyArray<ManagedFileInfo>, ManagedFileError> = Effect.suspend(() =>
      backend.peekLedger("status", scope.ledgerBase).pipe(
        Effect.flatMap((entries) =>
          Effect.forEach(entries, (entry) =>
            backend.resolveBase(entry.base ?? scope.defaultBase, "status").pipe(
              Effect.flatMap((base) => backend.resolveTarget(base, entry.path, "status")),
              Effect.flatMap((abs) => backend.readMaybe(abs, "status")),
              Effect.map(
                (disk): ManagedFileInfo => ({
                  path: entry.path as PortablePath,
                  owner: entry.owner,
                  mode: entry.mode,
                  state: computeState(entry, disk),
                }),
              ),
            ),
          ),
        ),
      ),
    );

    const adopt = Effect.fn("ManagedFileService.adopt")(
      (path: PortablePath): Effect.Effect<void, ManagedFileError> =>
        backend.mutateLedger(
          "adopt",
          (entries) =>
            Effect.gen(function* () {
              const entry = entries.find((candidate) =>
                sameLedgerTarget(candidate, { path }, scope.defaultBase),
              );
              const base = yield* backend.resolveBase(entry?.base ?? scope.defaultBase, "adopt");
              const abs = yield* backend.resolveTarget(base, path, "adopt");
              const disk = yield* backend.readMaybe(abs, "adopt");
              if (disk !== null && entry) {
                const stripped =
                  entry.mode === "block"
                    ? stripBlockFences(entry.format, entry.marker, disk)
                    : stripFileMarker(entry.format, disk, entry.marker);
                if (stripped !== disk) yield* backend.writeAtomic(abs, stripped, "adopt");
              }
              const ledgerNext = yield* planLedgerWrite(
                { operation: "adopt", updatedAt: yield* nowIso },
                entry,
              );
              const next =
                ledgerNext !== undefined && ledgerNext !== entry
                  ? upsertEntry(entries, ledgerNext, scope.defaultBase)
                  : entries;
              return [undefined, next] as const;
            }),
          scope.ledgerBase,
        ),
    );

    const release = Effect.fn("ManagedFileService.release")(
      (path: PortablePath): Effect.Effect<void, ManagedFileError> =>
        backend.mutateLedger(
          "release",
          Effect.fnUntraced(function* (entries: ReadonlyArray<LedgerEntry>) {
            const entry = entries.find((candidate) =>
              sameLedgerTarget(candidate, { path }, scope.defaultBase),
            );
            const ledgerNext = yield* planLedgerWrite(
              { operation: "release", updatedAt: yield* nowIso },
              entry,
            );
            return [
              undefined,
              ledgerNext !== undefined && ledgerNext !== entry
                ? upsertEntry(entries, ledgerNext, scope.defaultBase)
                : entries,
            ] as const;
          }),
          scope.ledgerBase,
        ),
    );

    return ManagedFileService.of({
      plan,
      apply,
      remove,
      status: status.pipe(Effect.withSpan("ManagedFileService.status")),
      adopt,
      release,
    });
  });

export const makeManagedFileServiceFactory = (
  backend: ManagedFileBackend,
  events: ManagedFileEvents = noopManagedFileEvents,
): Effect.Effect<Context.Service.Shape<typeof ManagedFileServiceFactory>> =>
  Effect.succeed({
    forBase: (base) => makeManagedFileService(backend, events, { defaultBase: base, ledgerBase: base }),
  });

const stripBlockFences = (format: FileFormat, marker: string, content: string): string => {
  const prefix = commentPrefix(format) ?? "#";
  const location = findBlock(prefix, marker, content);
  if (!location.found) return content;
  const inner = location.slice.split(/\r?\n/u).slice(1, -1).join("\n");
  const before = location.before === "" ? "" : `${location.before}\n`;
  const after = location.after === "" ? "" : `\n${location.after.replace(/^\n+/u, "")}`;
  return `${before}${inner}${after}`.replace(/\n*$/u, "\n");
};

const computeState = (entry: LedgerEntry, disk: string | null): ManagedFileInfo["state"] => {
  if (disk === null) return "missing";
  if (entry.state === "adopted") return "adopted";
  if (entry.mode === "block") {
    const prefix = commentPrefix(entry.format) ?? "#";
    const location = findBlock(prefix, entry.marker, disk);
    if (!location.found) return "adopted";
    return sha256Hex(location.slice) === entry.lastWrittenChecksum ? "managed" : "conflict";
  }
  if (!hasFileMarker(entry.format, disk, entry.marker) && canCarryFileMarker(entry.format, disk))
    return "adopted";
  return sha256Hex(disk) === entry.lastWrittenChecksum ? "managed" : "conflict";
};

// ----- Disk-backed Live backend + Layer -----------------------------------

const containmentError = (operation: ManagedFileOperation, path: string): ManagedFileError =>
  new ManagedFileError({
    reason: "path",
    operation,
    path,
    remediation: "Managed-file paths must stay inside the resolved base (app root).",
  });

const resolveContained = async (base: string, relPath: string): Promise<string | null> => {
  if (isAbsolute(relPath)) return null;
  const target = resolve(base, relPath);
  const realBase = await realpathOrSelf(base);
  const found = await findRealpathAncestor(target, realpathIfExists);
  const real = found === null ? target : resolve(found.realAncestor, relative(found.ancestor, target));
  if (!isPathWithin(realBase, real)) return null;
  if (relative(resolve(realBase, relPath), real) !== "") return null;
  return target;
};

const realpathOrSelf = async (path: string): Promise<string> => {
  const { realpath } = await import("node:fs/promises");
  return realpath(path).catch(() => path);
};

const realpathIfExists = async (path: string): Promise<string | null> => {
  const { realpath } = await import("node:fs/promises");
  return realpath(path).catch((cause: { code?: string }) => {
    if (cause.code === "ENOENT" || cause.code === "ENOTDIR") return null;
    throw cause;
  });
};

const isMissingPath = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  ((cause as { readonly code?: unknown }).code === "ENOENT" ||
    (cause as { readonly code?: unknown }).code === "ENOTDIR");

type RawRead =
  | { readonly kind: "missing" }
  | { readonly kind: "invalid" }
  | { readonly kind: "text"; readonly text: string };

const readRawFile = async (abs: string): Promise<RawRead> => {
  const { readFile } = await import("node:fs/promises");
  let bytes: Uint8Array;
  try {
    bytes = await readFile(abs);
  } catch (cause) {
    if (isMissingPath(cause)) return { kind: "missing" };
    throw cause;
  }
  try {
    return { kind: "text", text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    return { kind: "invalid" };
  }
};

const rawTextResult = (
  read: RawRead,
  operation: ManagedFileOperation,
  abs: string,
): Effect.Effect<string | null, ManagedFileError> => {
  switch (read.kind) {
    case "missing":
      return Effect.succeed(null);
    case "invalid":
      return fail("decode", operation, {
        path: abs,
        remediation: `${abs} is not valid UTF-8 text; Lando only edits UTF-8 text files.`,
      });
    case "text":
      return Effect.succeed(read.text);
  }
};

/** Build the disk-backed backend rooted at `cwd` with the ledger under userData. */
export const makeDiskBackend = Effect.fnUntraced(function* (options: {
  readonly defaultBase: () => string;
  readonly ledgerRoot: () => string;
  readonly privateFileAccess: PrivateFileAccess;
  /** Test seam: runs inside the commit guard's window, after staging and before the re-read. */
  readonly beforeCommitCheck?: () => Promise<void> | void;
  /** Test seam for filesystem publication and cleanup failures. */
  readonly atomicWrite?: typeof writeFileAtomicScoped;
}): Effect.fn.Return<ManagedFileBackend> {
  const stateStore = makeStateStore({ privateFileAccess: options.privateFileAccess });

  const ledgerLocation = (base: string): { readonly dir: string; readonly key: string } => {
    const file = makeLandoPaths({ userDataRoot: options.ledgerRoot() }).managedFileLedger(deriveAppId(base));
    return { dir: dirname(file), key: basename(file) };
  };

  const ledgerBucketFor = (base: string, onCorrupt: "quarantine" | "discard") => {
    const { dir, key } = ledgerLocation(base);
    // The `{ path }` root must exist before `open`: containment realpath-checks
    // the deepest existing ancestor, which would sit above a missing root.
    return Effect.tryPromise({
      try: () => mkdir(dir, { recursive: true }),
      catch: (cause) =>
        new StateStoreError({
          reason: "io",
          operation: "open",
          path: dir,
          cause,
          remediation: `Create or fix permissions on managed-file ledger directory ${dir}.`,
        }),
    }).pipe(
      Effect.andThen(
        stateStore.open({
          root: { path: dir as AbsolutePath },
          key,
          version: LEDGER_VERSION,
          schema: LedgerStateSchema,
          onCorrupt,
          default: { entries: [] },
          lock: "advisory",
        }),
      ),
    );
  };

  const readonlyLedgerEntries = (
    operation: ManagedFileOperation,
    base = options.defaultBase(),
  ): Effect.Effect<ReadonlyArray<LedgerEntry>, ManagedFileError> => {
    const { dir } = ledgerLocation(base);
    return Effect.tryPromise({
      try: async () => {
        try {
          return (await stat(dir)).isDirectory();
        } catch (cause) {
          if (isMissingPath(cause)) return false;
          throw cause;
        }
      },
      catch: (cause) =>
        new StateStoreError({
          reason: "io",
          operation: "open",
          path: dir,
          cause,
          remediation: `Create or fix permissions on managed-file ledger directory ${dir}.`,
        }),
    }).pipe(
      Effect.flatMap((exists) => (exists ? ledgerBucketFor(base, "discard") : Effect.succeed(null))),
      Effect.flatMap((bucket) => (bucket === null ? Effect.succeed({ entries: [] }) : bucket.get)),
      Effect.map((state) => state?.entries ?? []),
      mapFailures((cause) => storeAwareManagedFileError(operation, cause)),
    );
  };

  return {
    resolveBase: (base) => Effect.succeed(base ?? options.defaultBase()),
    resolveTarget: (base, relPath, operation) =>
      Effect.tryPromise({
        try: () => resolveContained(base, relPath),
        catch: (cause) =>
          new ManagedFileError({
            reason: "io",
            operation,
            path: relPath,
            cause,
            remediation: remediationForReason("io"),
          }),
      }).pipe(
        Effect.flatMap((abs) =>
          abs === null ? Effect.fail(containmentError(operation, relPath)) : Effect.succeed(abs),
        ),
      ),
    readMaybe: (abs, operation) =>
      Effect.tryPromise({
        try: async () => {
          const { readFile } = await import("node:fs/promises");
          return (await readFile(abs, "utf8")) as string;
        },
        catch: (cause) =>
          (cause as { code?: string }).code === "ENOENT"
            ? new ManagedFileError({
                reason: "io",
                operation,
                path: abs,
                cause: "ENOENT",
                remediation: `Create ${abs} or point the managed file at an existing path.`,
              })
            : new ManagedFileError({
                reason: "io",
                operation,
                path: abs,
                cause,
                remediation: remediationForReason("io"),
              }),
      }).pipe(
        Effect.catchIf(
          (error) => error.cause === "ENOENT",
          () => Effect.succeed<string | null>(null),
        ),
      ),
    readRawMaybe: (abs, operation) =>
      Effect.tryPromise({
        try: () => readRawFile(abs),
        catch: (cause) =>
          new ManagedFileError({
            reason: "io",
            operation,
            path: abs,
            cause,
            remediation: remediationForReason("io"),
          }),
      }).pipe(Effect.flatMap((read) => rawTextResult(read, operation, abs))),
    modeOf: (abs, operation) =>
      Effect.tryPromise({
        try: async () => {
          try {
            return (await stat(abs)).mode & 0o777;
          } catch (cause) {
            if (isMissingPath(cause)) return undefined;
            throw cause;
          }
        },
        catch: (cause) =>
          new ManagedFileError({
            reason: "io",
            operation,
            path: abs,
            cause,
            remediation: remediationForReason("io"),
          }),
      }),
    writeAtomic: (abs, content, operation, mode, guard) =>
      (options.atomicWrite ?? writeFileAtomicScoped)(abs, content, {
        ...(mode === undefined ? {} : { mode }),
        privateFileAccess: options.privateFileAccess.enforce,
        ...(guard === undefined
          ? {}
          : {
              createOnly: guard.createOnly === true,
              beforeCommit: async () => {
                await options.beforeCommitCheck?.();
                if (guard.createOnly) {
                  // Check the parent without resolving a leaf that the no-replace
                  // publication must treat as an occupied name, even if dangling.
                  const parent = await resolveContained(guard.base, dirname(guard.relPath));
                  if (parent !== dirname(abs)) throw containmentError(operation, guard.relPath);
                  return;
                }
                const resolved = await resolveContained(guard.base, guard.relPath);
                if (resolved === null || resolved !== abs) throw containmentError(operation, guard.relPath);
                const read = await readRawFile(abs);
                if (read.kind === "invalid")
                  throw new ManagedFileError({
                    reason: "decode",
                    operation,
                    path: abs,
                    remediation: `${abs} is not valid UTF-8 text; Lando only edits UTF-8 text files.`,
                  });
                const fresh = read.kind === "text" ? read.text : null;
                if (fresh !== guard.observed) throw new AtomicCommitAborted();
              },
            }),
      }).pipe(
        Effect.as("committed" as const),
        Effect.catchIf(
          (cause) => cause instanceof AtomicCommitAborted,
          () => Effect.succeed("stale" as const),
        ),
        mapFailures((cause) =>
          cause instanceof ManagedFileError
            ? cause
            : new ManagedFileError({
                reason: "io",
                operation,
                path: abs,
                cause,
                remediation: remediationForReason("io"),
              }),
        ),
      ),
    removeFile: (abs, operation) =>
      Effect.tryPromise({
        try: async () => {
          const { unlink } = await import("node:fs/promises");
          await unlink(abs).catch((cause: { code?: string }) => {
            if (cause.code !== "ENOENT") throw cause;
          });
        },
        catch: (cause) =>
          new ManagedFileError({
            reason: "io",
            operation,
            path: abs,
            cause,
            remediation: remediationForReason("io"),
          }),
      }),
    peekLedger: (operation, base) => readonlyLedgerEntries(operation, base),
    mutateLedger: (operation, f, base) =>
      ledgerBucketFor(base ?? options.defaultBase(), "quarantine").pipe(
        Effect.flatMap((bucket) =>
          bucket.mutate((state) => {
            const entries = state?.entries ?? [];
            return f(entries).pipe(Effect.map((outcome) => planLedgerStateWrite(entries, outcome)));
          }),
        ),
        mapFailures((cause) =>
          isManagedFileError(cause) ? cause : storeAwareManagedFileError(operation, cause),
        ),
      ),
  } satisfies ManagedFileBackend;
});

const deriveAppId = (base: string): string => {
  const name = (base.split(/[\\/]/u).filter(Boolean).pop() ?? "app").replace(/[^A-Za-z0-9._-]/gu, "-");
  return `${name}-${sha256Hex(resolve(base)).slice(0, 12)}`;
};

const makeManagedFileEvents = (
  eventService: Option.Option<Context.Service.Shape<typeof EventService>>,
  redactText: (text: string) => string,
): ManagedFileEvents => ({
  redactText,
  publish: Option.match(eventService, {
    onNone: () => () => Effect.void,
    onSome:
      (service) =>
      (event): Effect.Effect<void> =>
        service.publish(event).pipe(Effect.catchCause(() => Effect.void)),
  }),
});

/**
 * The disk-backed `ManagedFileService` layer, available at bootstrap `minimal`.
 * Constructing it touches no provider, network, or plugin module. `EventService`
 * and `RedactionService` are resolved optionally from the layer build context
 * (the bootstrap layer `Layer.provide`s them) so library callers without them
 * still work; an absent `RedactionService` falls back to the standalone secrets
 * redactor so event payloads are never retained raw.
 */
const dependenciesForPrivateFileAccess = Effect.fnUntraced(function* (privateFileAccess: PrivateFileAccess) {
  const paths = yield* Effect.serviceOption(PathsService);
  const ledgerRoot =
    paths._tag === "Some" ? paths.value.roots.userDataRoot : resolveLandoRoots().userDataRoot;
  const backend = yield* makeDiskBackend({
    defaultBase: () => process.cwd(),
    ledgerRoot: () => ledgerRoot,
    privateFileAccess,
  });
  const eventService = yield* Effect.serviceOption(EventService);
  const redaction = yield* Effect.serviceOption(RedactionService);
  const redactorOptions = { sourceEnv: { ...process.env } };
  const redactor =
    redaction._tag === "None"
      ? createStandaloneRedactor("secrets", redactorOptions)
      : yield* redaction.value.forProfile("secrets", redactorOptions);
  return { backend, events: makeManagedFileEvents(eventService, redactor.redactString) };
});

const layerForPrivateFileAccess = (privateFileAccess: PrivateFileAccess): Layer.Layer<ManagedFileService> =>
  Layer.effect(
    ManagedFileService,
    dependenciesForPrivateFileAccess(privateFileAccess).pipe(
      Effect.flatMap(({ backend, events }) => makeManagedFileService(backend, events)),
    ),
  );

export const layerWithPrivateFileAccess: Layer.Layer<ManagedFileService, never, PrivateFileAccessService> =
  Layer.unwrap(Effect.map(PrivateFileAccessService, layerForPrivateFileAccess));

export const layer: Layer.Layer<ManagedFileService> = layerWithPrivateFileAccess.pipe(
  Layer.provide(PrivateFileAccessService.layer),
);

export const layerFactoryWithPrivateFileAccess: Layer.Layer<
  ManagedFileServiceFactory,
  never,
  PrivateFileAccessService
> = Layer.unwrap(
  Effect.map(PrivateFileAccessService, (privateFileAccess) =>
    Layer.effect(
      ManagedFileServiceFactory,
      dependenciesForPrivateFileAccess(privateFileAccess).pipe(
        Effect.flatMap(({ backend, events }) => makeManagedFileServiceFactory(backend, events)),
      ),
    ),
  ),
);

export const layerServicesWithPrivateFileAccess = Layer.merge(
  layerWithPrivateFileAccess,
  layerFactoryWithPrivateFileAccess,
);

export const layerFactory = layerFactoryWithPrivateFileAccess.pipe(
  Layer.provide(PrivateFileAccessService.layer),
);
