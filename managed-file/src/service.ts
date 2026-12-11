// Minimal `ManagedFileService` implementation: atomic marker-based file writes
// and fenced-block splicing with path containment and redacted lifecycle events.

import { readFile, realpath, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { isPathWithin } from "@lando/paths";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { ManagedFileError, isErrnoCode } from "@lando/sdk/errors";
import {
  ManagedFileConflictDetectedEvent,
  ManagedFileSkippedEvent,
  PostManagedFileWriteEvent,
  PreManagedFileWriteEvent,
} from "@lando/sdk/events";
import type {
  ManagedFile,
  ManagedFileAction,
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
} from "@lando/sdk/services";
import { AtomicCommitAborted, writeFileAtomicScoped } from "@lando/state-store/atomic";
import { findRealpathAncestor } from "@lando/state-store/paths";
import { ByteSize, type Context, DateTime, Effect, Layer, Option } from "effect";
import { type ManagedFileOperation, encode as encodeFormat } from "./codecs.ts";
import {
  appendBlock,
  commentPrefix,
  composeBlock,
  composeFileContent,
  containsBlockFence,
  hasFileMarker,
  locateBlockSpan,
  normalizeBlockText,
  retireBlock,
  spliceBlock,
} from "./marker.ts";

// ----- Backend seam (disk vs in-memory) -----------------------------------

export type CommitGuard = {
  readonly base: string;
  readonly relPath: string;
} & (
  | { readonly observed: string | null; readonly createOnly?: never }
  | { readonly observed: null; readonly createOnly: true }
);

export interface ManagedFileBackend {
  readonly resolveBase: (
    base: string | undefined,
    operation: ManagedFileOperation,
  ) => Effect.Effect<string, ManagedFileError>;
  readonly resolveTarget: (
    base: string,
    relPath: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<string, ManagedFileError>;
  readonly readMaybe: (
    abs: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<string | null, ManagedFileError>;
  readonly readRawMaybe: (
    abs: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<string | null, ManagedFileError>;
  readonly modeOf: (
    abs: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<number | undefined, ManagedFileError>;
  readonly writeAtomic: (
    abs: string,
    content: string,
    operation: ManagedFileOperation,
    mode?: number,
    guard?: CommitGuard,
  ) => Effect.Effect<"committed" | "stale", ManagedFileError>;
  readonly removeFile: (
    abs: string,
    operation: ManagedFileOperation,
  ) => Effect.Effect<void, ManagedFileError>;
}

// ----- Event seam (redact -> publish) -------------------------------------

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
      return "Fix the on-disk file so it decodes as UTF-8 text, then retry.";
    case "conflict":
      return "Resolve the conflicting file edit, then retry.";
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

// ----- Content rendering & decisions --------------------------------------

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
      return fail("format", operation, {
        path: mf.path,
        remediation: `\`${content.kind}\` content rendering is not supported; use \`text\` or \`structured\` content.`,
      });
  }
};

interface Decision {
  readonly action: ManagedFileAction;
  readonly relPath: string;
  readonly abs: string;
  readonly write?: string;
  readonly failConflict?: boolean;
  readonly failRemediation?: string;
  readonly seedApplied?: boolean;
  readonly ensure?: { readonly observed: string | null };
}

const decideFile = (
  mf: ManagedFile,
  relPath: string,
  abs: string,
  marker: string,
  disk: string | null,
  operation: ManagedFileOperation,
): Effect.Effect<Decision, ManagedFileError> =>
  renderBody(mf, operation).pipe(
    Effect.map((body): Decision => {
      const desired = composeFileContent(mf.format, marker, body);
      if (disk === null) return { action: "create", relPath, abs, write: desired };
      if (!hasFileMarker(mf.format, disk, marker)) return { action: "skip-adopted", relPath, abs };
      if (disk === desired) return { action: "skip-unchanged", relPath, abs };
      return { action: "update", relPath, abs, write: desired };
    }),
  );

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

const malformedBlockDecision = (relPath: string, abs: string): Decision => ({
  action: "conflict",
  relPath,
  abs,
  failConflict: true,
  failRemediation: `The Lando block markers in ${relPath} are incomplete or duplicated. Delete the marker lines and any leftover lines of the old block, then run the command again; Lando appends a fresh block.`,
});

const decideBlock = (
  backend: ManagedFileBackend,
  mf: ManagedFile,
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
  const ensureBlock = mf.ensureBlock;
  if (ensureBlock?.retire === true) {
    const skipped: Decision = { action: "skip-unchanged", relPath, abs };
    if (disk === null) return Effect.succeed(skipped);
    const span = locateBlockSpan(prefix, marker, disk);
    if (span.kind === "malformed") return Effect.succeed(malformedBlockDecision(relPath, abs));
    if (span.kind === "absent") return Effect.succeed(skipped);
    const write = retireBlock(disk, span);
    return Effect.succeed(
      write === disk ? skipped : { action: "update", relPath, abs, write, ensure: { observed: disk } },
    );
  }
  const notice = ensureBlock?.notice;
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
          const seed = yield* readSeed(backend, base, ensureBlock?.seed, operation);
          if (seed !== undefined && containsBlockFence(prefix, marker, seed)) {
            const seedPath = ensureBlock?.seed ?? relPath;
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
            ...(ensureBlock === undefined ? {} : { ensure: { observed: null } }),
            ...(seed === undefined ? {} : { seedApplied: true }),
          };
        }
        const span = locateBlockSpan(prefix, marker, disk);
        if (span.kind === "malformed") return malformedBlockDecision(relPath, abs);
        if (span.kind === "absent") {
          return ensureBlock === undefined
            ? { action: "skip-adopted", relPath, abs }
            : {
                action: "update",
                relPath,
                abs,
                write: appendBlock(disk, desiredBlock),
                ensure: { observed: disk },
              };
        }
        if (normalizeBlockText(span.text) === normalizeBlockText(desiredBlock)) {
          return { action: "skip-unchanged", relPath, abs };
        }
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

const decideOne = Effect.fnUntraced(function* (
  backend: ManagedFileBackend,
  mf: ManagedFile,
  operation: ManagedFileOperation,
  pendingDisk?: ReadonlyMap<string, string | null>,
): Effect.fn.Return<Decision, ManagedFileError> {
  if (mf.mode === "keys") {
    return yield* fail("format", operation, {
      path: mf.path,
      remediation: "`keys`-mode structured merge is not supported; use `file` or `block`.",
    });
  }
  const marker = mf.marker ?? mf.id;
  const base = yield* backend.resolveBase(mf.base, operation);
  const abs = yield* backend.resolveTarget(base, mf.path, operation);
  const disk = pendingDisk?.has(abs)
    ? (pendingDisk.get(abs) ?? null)
    : yield* mf.mode === "block" && mf.ensureBlock !== undefined
        ? backend.readRawMaybe(abs, operation)
        : backend.readMaybe(abs, operation);
  return mf.mode === "file"
    ? yield* decideFile(mf, mf.path, abs, marker, disk, operation)
    : yield* decideBlock(backend, mf, abs, marker, base, disk, operation);
});

// ----- Events & service factory -------------------------------------------

const eventSummary = (mf: ManagedFile, decision: Decision): string => {
  const bytes =
    decision.write !== undefined
      ? ` (${ByteSize.format(ByteSize.bytes(Buffer.byteLength(decision.write, "utf8")))})`
      : "";
  return `${decision.action} ${mf.mode}/${mf.format}${bytes}`;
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

export const makeManagedFileService = (
  backend: ManagedFileBackend,
  events: ManagedFileEvents = noopManagedFileEvents,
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
                summary: events.redactText(eventSummary(mf, decision)),
              },
              timestamp,
            ),
          ),
        ),
      );

    const plan = Effect.fn("ManagedFileService.plan")(function* (
      files: ReadonlyArray<ManagedFile>,
    ): Effect.fn.Return<ManagedFilePlan, ManagedFileError> {
      const pendingDisk = new Map<string, string | null>();
      const results: Array<ManagedFilePlan["entries"][number]> = [];
      for (const mf of files) {
        const decision = yield* decideOne(backend, mf, "plan", pendingDisk);
        if (decision.write !== undefined) pendingDisk.set(decision.abs, decision.write);
        results.push({ id: mf.id, path: decision.relPath as PortablePath, action: decision.action });
      }
      return { entries: results };
    });

    const apply = Effect.fn("ManagedFileService.apply")(function* (
      files: ReadonlyArray<ManagedFile>,
      _opts?: ManagedFileApplyOptions,
    ): Effect.fn.Return<ManagedFileResult, ManagedFileError> {
      const pendingDisk = new Map<string, string | null>();
      const prepared: Array<{ readonly mf: ManagedFile; readonly decision: Decision }> = [];
      for (const mf of files) {
        const decision = yield* decideOne(backend, mf, "apply", pendingDisk);
        if (decision.failConflict) {
          yield* publishLifecycle("managed-file-conflict-detected", mf, decision);
          return yield* fail("conflict", "apply", {
            path: decision.relPath,
            remediation:
              decision.failRemediation ?? "The managed file has conflicting changes; resolve them and retry.",
          });
        }
        if (decision.write !== undefined) pendingDisk.set(decision.abs, decision.write);
        prepared.push({ mf, decision });
      }

      const results: Array<ManagedFileResult["entries"][number]> = [];
      const record = (mf: ManagedFile, decision: Decision) => {
        results.push({
          id: mf.id,
          path: decision.relPath as PortablePath,
          action: decision.action,
          ...(decision.seedApplied === true ? { seedApplied: true } : {}),
        });
      };

      for (const item of prepared) {
        const { mf } = item;
        let decision = item.decision;
        if (decision.write === undefined) {
          record(mf, decision);
          yield* publishLifecycle(
            decision.action === "conflict" ? "managed-file-conflict-detected" : "managed-file-skipped",
            mf,
            decision,
          );
          continue;
        }
        yield* publishLifecycle("pre-managed-file-write", mf, decision);
        const base = yield* backend.resolveBase(mf.base, "apply");
        const mode = decision.ensure === undefined ? undefined : yield* backend.modeOf(decision.abs, "apply");
        const createOnly = decision.action === "create" && decision.ensure === undefined;
        if (decision.ensure !== undefined || createOnly) {
          const committed = yield* backend.writeAtomic(decision.abs, decision.write, "apply", mode, {
            ...(createOnly
              ? { observed: null, createOnly: true }
              : { observed: decision.ensure?.observed ?? null }),
            base,
            relPath: mf.path,
          });
          if (committed === "stale") {
            const changed = (current: Decision) =>
              publishLifecycle("managed-file-conflict-detected", mf, current).pipe(
                Effect.andThen(
                  fail("conflict", "apply", {
                    path: current.relPath,
                    remediation: `${current.relPath} changed while Lando was updating it; run the command again.`,
                  }),
                ),
              );
            if (createOnly) return yield* changed(decision);
            const fresh = yield* backend.readRawMaybe(decision.abs, "apply");
            const retried = yield* decideOne(backend, mf, "apply", new Map([[decision.abs, fresh]]));
            if (retried.failConflict) return yield* changed(retried);
            if (retried.write === undefined) {
              record(mf, retried);
              yield* publishLifecycle("managed-file-skipped", mf, retried);
              continue;
            }
            decision = retried;
            const retryMode = yield* backend.modeOf(decision.abs, "apply");
            const second = yield* backend.writeAtomic(decision.abs, retried.write, "apply", retryMode, {
              observed: retried.ensure?.observed ?? fresh,
              base,
              relPath: mf.path,
            });
            if (second === "stale") return yield* changed(retried);
          }
        } else {
          yield* backend.writeAtomic(decision.abs, decision.write, "apply", mode);
        }
        record(mf, decision);
        yield* publishLifecycle("post-managed-file-write", mf, decision);
      }
      return { entries: results };
    });

    const remove = Effect.fn("ManagedFileService.remove")(function* (
      selector: ManagedFileSelector,
    ): Effect.fn.Return<ManagedFileResult, ManagedFileError> {
      if (selector.path === undefined) return { entries: [] };
      const base = yield* backend.resolveBase(selector.base, "remove");
      const abs = yield* backend.resolveTarget(base, selector.path, "remove");
      const disk = yield* backend.readMaybe(abs, "remove");
      if (disk === null) return { entries: [] };
      const format = selector.format ?? "text";
      const marker = selector.marker ?? selector.id;
      if (marker !== undefined && hasFileMarker(format, disk, marker)) {
        yield* backend.removeFile(abs, "remove");
        return {
          entries: [{ id: selector.id ?? marker, path: selector.path, action: "update" }],
        };
      }
      return { entries: [] };
    });

    return ManagedFileService.of({ plan, apply, remove });
  });

// ----- Disk-backed backend + Layer ----------------------------------------

const containmentError = (operation: ManagedFileOperation, path: string): ManagedFileError =>
  new ManagedFileError({
    reason: "path",
    operation,
    path,
    remediation: "Managed-file paths must stay inside the resolved base (app root).",
  });

const realpathOrSelf = (path: string): Promise<string> => realpath(path).catch(() => path);

const realpathIfExists = (path: string): Promise<string | null> =>
  realpath(path).catch((cause) => {
    if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return null;
    throw cause;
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

type RawRead =
  | { readonly kind: "missing" }
  | { readonly kind: "invalid" }
  | { readonly kind: "text"; readonly text: string };

const readRawFile = async (abs: string): Promise<RawRead> => {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(abs);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return { kind: "missing" };
    throw cause;
  }
  try {
    return { kind: "text", text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    return { kind: "invalid" };
  }
};

export const makeDiskBackend = Effect.fnUntraced(function* (options: {
  readonly defaultBase: () => string;
  /** Test seam: runs inside the commit guard's window, after staging and before the re-read. */
  readonly beforeCommitCheck?: () => Promise<void> | void;
  /** Test seam for filesystem publication and cleanup failures. */
  readonly atomicWrite?: typeof writeFileAtomicScoped;
}): Effect.fn.Return<ManagedFileBackend> {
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
          try {
            return await readFile(abs, "utf8");
          } catch (cause) {
            if (isErrnoCode(cause, "ENOENT")) return null;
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
      }).pipe(
        Effect.flatMap((read) => {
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
            default:
              return read satisfies never;
          }
        }),
      ),
    modeOf: (abs, operation) =>
      Effect.tryPromise({
        try: async () => {
          try {
            return (await stat(abs)).mode & 0o777;
          } catch (cause) {
            if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return undefined;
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
        ...(guard === undefined
          ? {}
          : {
              createOnly: guard.createOnly === true,
              beforeCommit: async () => {
                await options.beforeCommitCheck?.();
                if (guard.createOnly) {
                  const parent = await resolveContained(guard.base, dirname(guard.relPath));
                  if (parent !== dirname(abs)) throw containmentError(operation, guard.relPath);
                  return;
                }
                const resolved = await resolveContained(guard.base, guard.relPath);
                if (resolved === null || resolved !== abs) throw containmentError(operation, guard.relPath);
                const read = await readRawFile(abs);
                if (read.kind === "invalid") {
                  throw new ManagedFileError({
                    reason: "decode",
                    operation,
                    path: abs,
                    remediation: `${abs} is not valid UTF-8 text; Lando only edits UTF-8 text files.`,
                  });
                }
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
          await unlink(abs).catch((cause) => {
            if (!isErrnoCode(cause, "ENOENT")) throw cause;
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
  } satisfies ManagedFileBackend;
});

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
 * `EventService` and `RedactionService` are resolved optionally from the layer
 * build context; an absent `RedactionService` falls back to the standalone
 * secrets redactor so event payloads are never retained raw.
 */
export const layer: Layer.Layer<ManagedFileService> = Layer.effect(
  ManagedFileService,
  Effect.gen(function* () {
    const backend = yield* makeDiskBackend({ defaultBase: () => process.cwd() });
    const eventService = yield* Effect.serviceOption(EventService);
    const redaction = yield* Effect.serviceOption(RedactionService);
    const redactorOptions = { sourceEnv: { ...process.env } };
    const redactor =
      redaction._tag === "None"
        ? createStandaloneRedactor("secrets", redactorOptions)
        : yield* redaction.value.forProfile("secrets", redactorOptions);
    return yield* makeManagedFileService(backend, makeManagedFileEvents(eventService, redactor.redactString));
  }),
);
