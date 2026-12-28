import { randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  ConfigError,
  ConfigWriteConflictError,
  LandofileWriteValidationError,
  NotImplementedError,
  isErrnoCode,
} from "@lando/sdk/errors";
import type { ValidationIssue } from "@lando/sdk/schema";
import { writeFileAtomicScoped } from "@lando/state-store/atomic";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Effect, Predicate, Result } from "effect";
import type { EditorRunResult } from "./editor.ts";
import { mergeConfigText } from "./merge.ts";
import {
  type ConfigSnapshot,
  configSnapshotText,
  configSnapshotsMatch,
  publishIfUnchanged,
  readConfigSnapshotBytes,
} from "./publish.ts";
import { writeConfigCommand } from "./write-advice.ts";

interface ConfigStoreFields<ERead, EWrite, RRead> {
  readonly file: string;
  /** The command family users run, for example `lando app:config`. */
  readonly command: string;
  readonly local?: boolean;
  readonly commandId: string;
  readonly label: string;
  /** Checks that must hold before every read and again before publishing. */
  readonly ready: Effect.Effect<void, ERead, RRead>;
  readonly readFailure: (cause: unknown) => ERead;
  readonly writeFailure: (cause: unknown) => EWrite;
  readonly recoveryDir: Effect.Effect<string, ERead, RRead>;
}

export interface ConfigStore<ERead, EWrite, ELock, RRead, RLock>
  extends ConfigStoreFields<ERead, EWrite, RRead> {
  /** Serializes this document's cooperating writers. Dry runs never take it. */
  readonly withLock: <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.Effect<A, E | ELock, R | RLock>;
}

/**
 * Describe a config document. Name the lock's failures and services in `lockedBy`: TypeScript
 * cannot infer them from a generic wrapper.
 */
export const configStore = <ERead, EWrite, RRead>(fields: ConfigStoreFields<ERead, EWrite, RRead>) => ({
  lockedBy: <ELock = never, RLock = never>(
    withLock: <A, E, R>(body: Effect.Effect<A, E, R>) => Effect.Effect<A, E | ELock, R | RLock>,
  ): ConfigStore<ERead, EWrite, ELock, RRead, RLock> => ({ ...fields, withLock }),
});

type WriteVerb = "set" | "unset" | "edit";

/** One attempt's view of the file: the text it read, and a writer bound to those bytes. */
export interface ConfigWriteAttempt<ERead, EWrite, RRead> {
  readonly text: string;
  readonly writeText: (
    file: string,
    content: string,
  ) => Effect.Effect<
    void,
    ConfigWriteConflictError | ConfigError | NotImplementedError | ERead | EWrite,
    RRead
  >;
}

const SET_ATTEMPTS = 3;

const storeCommand = (
  store: Pick<ConfigStoreFields<unknown, unknown, unknown>, "command" | "local">,
  verb: WriteVerb,
) => writeConfigCommand({ configCommand: store.command, local: store.local === true }, verb);

const symlinkRefusal = (store: ConfigStore<unknown, unknown, unknown, unknown, unknown>, verb: WriteVerb) =>
  new NotImplementedError({
    message: `\`${storeCommand(store, verb)}\` does not write through the symbolic link at ${store.file}.`,
    commandId: store.commandId,
    remediation: `Edit the file the link points to directly, or replace the link at ${store.file} with a regular file.`,
  });

const conflict = (store: ConfigStore<unknown, unknown, unknown, unknown, unknown>, verb: WriteVerb) =>
  new ConfigWriteConflictError({
    file: store.file,
    message: `The ${store.label} kept changing during \`${storeCommand(store, verb)}\`.`,
    remediation: `Retry \`${storeCommand(store, verb)}\` once nothing else is writing ${store.file}.`,
  });

const readConfigTarget = async (file: string): Promise<ConfigSnapshot | "link"> => {
  const entry = await lstat(file).catch((cause: unknown) => {
    if (isErrnoCode(cause, "ENOENT")) return undefined;
    throw cause;
  });
  return entry?.isSymbolicLink() === true ? "link" : readConfigSnapshotBytes(file);
};

const readStore = <ERead, EWrite, ELock, RRead, RLock>(
  store: ConfigStore<ERead, EWrite, ELock, RRead, RLock>,
  verb: WriteVerb,
) =>
  store.ready.pipe(
    Effect.andThen(
      Effect.tryPromise({
        try: () => readConfigTarget(store.file),
        catch: store.readFailure,
      }),
    ),
    Effect.flatMap((read) =>
      read === "link" ? Effect.fail(symlinkRefusal(store, verb)) : Effect.succeed(read),
    ),
  );

// Windows can report EPERM for a reader that disallows replacement as well as for an
// access denial. Only retry the rename of an existing file, never staging or creation.
const replaceDelaysMs = [20, 50, 100, 200];
const blockedReplacement = (cause: unknown) =>
  process.platform === "win32" &&
  Predicate.hasProperty(cause, "syscall") &&
  cause.syscall === "rename" &&
  (isErrnoCode(cause, "EPERM") || isErrnoCode(cause, "EBUSY"));

const attemptFor = <ERead, EWrite, ELock, RRead, RLock>(
  store: ConfigStore<ERead, EWrite, ELock, RRead, RLock>,
  snapshot: ConfigSnapshot,
  verb: WriteVerb,
): ConfigWriteAttempt<ERead, EWrite, RRead> => ({
  text: configSnapshotText(snapshot),
  writeText: Effect.fnUntraced(function* (file: string, content: string) {
    yield* store.ready;
    const publish = publishIfUnchanged({
      file,
      content,
      snapshot,
      readSnapshot: readConfigTarget,
      stale: () => conflict(store, verb),
      writeFailure: (cause) => ({ cause }),
    });
    for (let attempt = 0; ; attempt++) {
      const result = yield* Effect.result(publish);
      if (Result.isSuccess(result)) return;
      if (result.failure instanceof ConfigWriteConflictError) return yield* Effect.fail(result.failure);
      const { cause } = result.failure;
      if (snapshot === undefined || !blockedReplacement(cause))
        return yield* Effect.fail(store.writeFailure(cause));
      const delay = replaceDelaysMs[attempt];
      if (delay === undefined)
        return yield* Effect.fail(
          new ConfigError({
            path: file,
            cause,
            message: `Windows could not replace ${file}. Another program may have it open.`,
            remediation:
              "Close programs using the file and retry. If it still fails, check permissions on the file and its parent directory.",
          }),
        );
      // The failed scope already ran stage cleanup. Recheck readiness and symlinks, then
      // stage afresh with the same snapshot guard immediately before the next rename.
      yield* Effect.sleep(delay);
      const current = yield* readStore(store, verb);
      if (!configSnapshotsMatch(snapshot, current)) return yield* Effect.fail(conflict(store, verb));
    }
  }),
});

/**
 * Run one `set` or `unset` against the persisted file. A real write holds the store's lock from
 * the read through publication and starts over when another program changed the file meanwhile.
 */
export const mutateConfig = <A, E, R, ERead, EWrite, ELock, RRead, RLock>(
  store: ConfigStore<ERead, EWrite, ELock, RRead, RLock>,
  options: { readonly verb: "set" | "unset"; readonly dryRun: boolean },
  run: (attempt: ConfigWriteAttempt<ERead, EWrite, RRead>) => Effect.Effect<A, E, R>,
) => {
  const once = readStore(store, options.verb).pipe(
    Effect.flatMap((snapshot) => run(attemptFor(store, snapshot, options.verb))),
  );
  if (options.dryRun) return once;
  const attempt = (remaining: number): typeof once =>
    remaining <= 1
      ? once
      : once.pipe(
          Effect.catchIf(
            (error) => error instanceof ConfigWriteConflictError,
            () => attempt(remaining - 1),
          ),
        );
  return store.withLock(attempt(SET_ATTEMPTS));
};

export interface ConfigEditAttempt<ERead, EWrite, RRead> extends ConfigWriteAttempt<ERead, EWrite, RRead> {
  readonly edited: EditorRunResult | undefined;
}

const EDIT_ATTEMPTS = 3;

type EditRefusal =
  | { readonly kind: "overlap" }
  | { readonly kind: "changing" }
  | {
      readonly kind: "invalid";
      readonly reason: string;
      readonly issues: readonly ValidationIssue[] | undefined;
    };

// The merged file, not the buffer the user saved, failed to parse or validate.
const isInvalidMerge = (error: unknown): error is LandofileWriteValidationError | ConfigError =>
  error instanceof LandofileWriteValidationError || error instanceof ConfigError;

const keepEditedBuffer = Effect.fnUntraced(function* <ERead, EWrite, ELock, RRead, RLock>(
  store: ConfigStore<ERead, EWrite, ELock, RRead, RLock>,
  content: string,
) {
  const stamp = DateTime.formatIso(yield* DateTime.now).replaceAll(":", "-");
  const name = `${stamp}-${randomUUID().slice(0, 8)}-${basename(store.file).replace(/^\.+/u, "")}`;
  return yield* store.recoveryDir.pipe(
    Effect.flatMap((dir) =>
      PrivateFileAccessService.pipe(
        Effect.flatMap((access) =>
          Effect.tryPromise(() => mkdir(dir, { recursive: true, mode: 0o700 })).pipe(
            Effect.andThen(
              Effect.scoped(
                writeFileAtomicScoped(join(dir, name), content, {
                  mode: 0o600,
                  privateFileAccess: access.enforce,
                  createOnly: true,
                }),
              ),
            ),
          ),
        ),
        Effect.as(join(dir, name)),
      ),
    ),
    Effect.provide(PrivateFileAccessService.layer),
    Effect.catch((cause) => Effect.succeed({ unsaved: cause })),
  );
});

const issuesOf = (refusal: EditRefusal) =>
  refusal.kind === "invalid" && refusal.issues !== undefined ? { issues: refusal.issues } : {};

const refuseEdit = Effect.fnUntraced(function* <ERead, EWrite, ELock, RRead, RLock>(
  store: ConfigStore<ERead, EWrite, ELock, RRead, RLock>,
  content: string,
  refusal: EditRefusal,
) {
  const kept = yield* keepEditedBuffer(store, content);
  const message =
    refusal.kind === "overlap"
      ? `Your edits overlap changes made to the ${store.label} while the editor was open, so nothing was saved.`
      : refusal.kind === "changing"
        ? `The ${store.label} kept changing while your edits were saved, so nothing was saved.`
        : `Your edits and changes made to the ${store.label} while the editor was open combine into an invalid file, so nothing was saved: ${refusal.reason}`;
  if (typeof kept !== "string") {
    const reason = kept.unsaved instanceof Error ? kept.unsaved.message : String(kept.unsaved);
    return yield* Effect.fail(
      new ConfigWriteConflictError({
        file: store.file,
        message,
        ...issuesOf(refusal),
        remediation: `Your edits could not be kept in a recovery file (${reason}). Run \`${store.command} edit\` again and apply your changes to the current file.`,
      }),
    );
  }
  return yield* Effect.fail(
    new ConfigWriteConflictError({
      file: store.file,
      message,
      recoveryFile: kept,
      ...issuesOf(refusal),
      remediation: `Your edits are saved at ${kept}. Run \`${store.command} edit\` again and apply them to the current file.`,
    }),
  );
});

/**
 * Run one `edit`. The editor runs without the store's lock so other writers aren't blocked while
 * someone types. Saving takes the lock; when the file changed meanwhile, the buffer is merged
 * line by line with the current file and the merged text is saved over the current bytes.
 * Overlapping changes publish nothing and keep the buffer in a recovery file.
 */
export const editConfig = Effect.fnUntraced(function* <
  A extends object,
  E,
  R,
  ERead,
  EWrite,
  ELock,
  RRead,
  RLock,
>(
  store: ConfigStore<ERead, EWrite, ELock, RRead, RLock>,
  options: {
    readonly dryRun: boolean;
    readonly openEditor: ((text: string) => Promise<EditorRunResult>) | undefined;
  },
  run: (attempt: ConfigEditAttempt<ERead, EWrite, RRead>) => Effect.Effect<A, E, R>,
) {
  const snapshot = yield* readStore(store, "edit");
  const opened = configSnapshotText(snapshot);
  const { openEditor } = options;
  const edited = openEditor === undefined ? undefined : yield* Effect.promise(() => openEditor(opened));
  if (edited?.kind !== "edited") {
    const outcome = yield* run({ ...attemptFor(store, snapshot, "edit"), edited });
    return { ...outcome, merged: false };
  }
  const buffer = edited.content;
  type Saved =
    | { readonly _tag: "saved"; readonly outcome: A & { readonly merged: boolean } }
    | { readonly _tag: "refused"; readonly refusal: EditRefusal };
  const refused = (refusal: EditRefusal) => Effect.succeed<Saved>({ _tag: "refused", refusal });
  const once = readStore(store, "edit").pipe(
    Effect.flatMap((current) =>
      Effect.gen(function* () {
        const attempt = attemptFor(store, current, "edit");
        let nextEdited = edited;
        let merged = false;
        if (!configSnapshotsMatch(snapshot, current)) {
          const merge = mergeConfigText({ base: opened, ours: buffer, theirs: attempt.text });
          if (merge.kind === "conflict") return yield* refused({ kind: "overlap" });
          nextEdited = { kind: "edited", content: merge.text };
          // A buffer that adds nothing to the current file was not merged into it.
          merged = merge.text !== attempt.text;
        }
        // Only a failure before publication can come from the merged text; a write error stays one.
        let publishing = false;
        const saved = run({
          ...attempt,
          edited: nextEdited,
          writeText: (file, content) =>
            Effect.sync(() => {
              publishing = true;
            }).pipe(Effect.andThen(attempt.writeText(file, content))),
        }).pipe(Effect.map((outcome): Saved => ({ _tag: "saved", outcome: { ...outcome, merged } })));
        return yield* merged
          ? saved.pipe(
              Effect.catch((error) =>
                !publishing && isInvalidMerge(error)
                  ? refused({ kind: "invalid", reason: error.message, issues: error.issues })
                  : Effect.fail(error),
              ),
            )
          : saved;
      }),
    ),
  );
  const attempt = (remaining: number): typeof once =>
    once.pipe(
      Effect.catchIf(
        (error) => error instanceof ConfigWriteConflictError,
        () => (remaining <= 1 ? refused({ kind: "changing" }) : attempt(remaining - 1)),
      ),
    );
  const saved = yield* options.dryRun ? once : store.withLock(attempt(EDIT_ATTEMPTS));
  if (saved._tag === "refused") return yield* refuseEdit(store, buffer, saved.refusal);
  return saved.outcome;
});
