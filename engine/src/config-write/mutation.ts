import { randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { ConfigWriteConflictError, NotImplementedError, isErrnoCode } from "@lando/sdk/errors";
import { writeFileAtomicScoped } from "@lando/state-store/atomic";
import { DateTime, Effect } from "effect";
import type { EditorRunResult } from "./editor.ts";
import {
  type ConfigSnapshot,
  configSnapshotText,
  configSnapshotsMatch,
  publishIfUnchanged,
  readConfigSnapshotBytes,
} from "./publish.ts";

interface ConfigStoreFields<ERead, EWrite, RRead> {
  readonly file: string;
  /** The command family users run, for example `lando app:config`. */
  readonly command: string;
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
  ) => Effect.Effect<void, ConfigWriteConflictError | ERead | EWrite, RRead>;
}

const SET_ATTEMPTS = 3;

const symlinkRefusal = (store: ConfigStore<unknown, unknown, unknown, unknown, unknown>, verb: WriteVerb) =>
  new NotImplementedError({
    message: `\`${store.command} ${verb}\` does not write through the symbolic link at ${store.file}.`,
    commandId: store.commandId,
    remediation: `Edit the file the link points to directly, or replace the link at ${store.file} with a regular file.`,
  });

const conflict = (store: ConfigStore<unknown, unknown, unknown, unknown, unknown>, verb: WriteVerb) =>
  new ConfigWriteConflictError({
    file: store.file,
    message: `The ${store.label} kept changing during \`${store.command} ${verb}\`.`,
    remediation: `Retry \`${store.command} ${verb}\` once nothing else is writing ${store.file}.`,
  });

const readStore = <ERead, EWrite, ELock, RRead, RLock>(
  store: ConfigStore<ERead, EWrite, ELock, RRead, RLock>,
  verb: WriteVerb,
) =>
  store.ready.pipe(
    Effect.andThen(
      Effect.tryPromise({
        try: async (): Promise<ConfigSnapshot | "link"> => {
          const entry = await lstat(store.file).catch((cause: unknown) => {
            if (isErrnoCode(cause, "ENOENT")) return undefined;
            throw cause;
          });
          if (entry?.isSymbolicLink() === true) return "link";
          return readConfigSnapshotBytes(store.file);
        },
        catch: store.readFailure,
      }),
    ),
    Effect.flatMap((read) =>
      read === "link" ? Effect.fail(symlinkRefusal(store, verb)) : Effect.succeed(read),
    ),
  );

const attemptFor = <ERead, EWrite, ELock, RRead, RLock>(
  store: ConfigStore<ERead, EWrite, ELock, RRead, RLock>,
  snapshot: ConfigSnapshot,
  verb: WriteVerb,
): ConfigWriteAttempt<ERead, EWrite, RRead> => ({
  text: configSnapshotText(snapshot),
  writeText: (file, content) =>
    store.ready.pipe(
      Effect.andThen(
        publishIfUnchanged({
          file,
          content,
          snapshot,
          stale: () => conflict(store, verb),
          writeFailure: store.writeFailure,
        }),
      ),
    ),
});

/**
 * Run one `set` or `unset` against the persisted file. A real write holds the store's lock from
 * the read through publication and retries when an external writer changed the file meanwhile.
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

const keepEditedBuffer = Effect.fnUntraced(function* <ERead, EWrite, ELock, RRead, RLock>(
  store: ConfigStore<ERead, EWrite, ELock, RRead, RLock>,
  content: string,
) {
  const stamp = DateTime.formatIso(yield* DateTime.now).replaceAll(":", "-");
  const name = `${stamp}-${randomUUID().slice(0, 8)}-${basename(store.file).replace(/^\.+/u, "")}`;
  return yield* store.recoveryDir.pipe(
    Effect.flatMap((dir) =>
      Effect.tryPromise(() => mkdir(dir, { recursive: true, mode: 0o700 })).pipe(
        Effect.andThen(
          Effect.scoped(
            writeFileAtomicScoped(join(dir, name), content, {
              mode: 0o600,
              createOnly: true,
            }),
          ),
        ),
        Effect.as(join(dir, name)),
      ),
    ),
    Effect.catch((cause) => Effect.succeed({ unsaved: cause })),
  );
});

const refuseEditConflict = Effect.fnUntraced(function* <ERead, EWrite, ELock, RRead, RLock>(
  store: ConfigStore<ERead, EWrite, ELock, RRead, RLock>,
  content: string,
) {
  const kept = yield* keepEditedBuffer(store, content);
  const message = `The ${store.label} changed while the editor was open, so nothing was saved.`;
  if (typeof kept !== "string") {
    const reason = kept.unsaved instanceof Error ? kept.unsaved.message : String(kept.unsaved);
    return yield* Effect.fail(
      new ConfigWriteConflictError({
        file: store.file,
        message,
        remediation: `Your edits could not be kept in a recovery file (${reason}). Run \`${store.command} edit\` again and apply your changes to the current file.`,
      }),
    );
  }
  return yield* Effect.fail(
    new ConfigWriteConflictError({
      file: store.file,
      message,
      recoveryFile: kept,
      remediation: `Your edits are saved at ${kept}. Run \`${store.command} edit\` again and apply them to the current file.`,
    }),
  );
});

/**
 * Run one `edit`. The editor runs without holding the store's lock. Before saving, the file's
 * current bytes are checked against the opened snapshot; if another writer changed the file
 * meanwhile, nothing is overwritten and the edited buffer is preserved in a recovery file.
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
    | { readonly _tag: "conflict" };

  const save = readStore(store, "edit").pipe(
    Effect.flatMap((current) => {
      const attempt = attemptFor(store, current, "edit");
      if (!configSnapshotsMatch(snapshot, current)) {
        // An untouched buffer or one matching the current file needs no write and causes no conflict.
        if (buffer === opened || buffer === attempt.text) {
          return run({ ...attempt, edited: { kind: "edited", content: attempt.text } }).pipe(
            Effect.map((outcome): Saved => ({ _tag: "saved", outcome: { ...outcome, merged: false } })),
          );
        }
        return Effect.succeed<Saved>({ _tag: "conflict" });
      }
      return run({ ...attempt, edited }).pipe(
        Effect.map((outcome): Saved => ({ _tag: "saved", outcome: { ...outcome, merged: false } })),
        Effect.catchIf(
          (error) => error instanceof ConfigWriteConflictError,
          () => Effect.succeed<Saved>({ _tag: "conflict" }),
        ),
      );
    }),
  );

  const saved = yield* options.dryRun ? save : store.withLock(save);
  if (saved._tag === "conflict") return yield* refuseEditConflict(store, buffer);
  return saved.outcome;
});
