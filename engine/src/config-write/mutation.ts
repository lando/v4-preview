import { randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { ConfigWriteConflictError, NotImplementedError, isErrnoCode } from "@lando/sdk/errors";
import { writeFileAtomicScoped } from "@lando/state-store/atomic";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Effect } from "effect";
import type { EditorRunResult } from "./editor.ts";
import { mergeConfigText } from "./merge.ts";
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
  /** Where an `edit` keeps a buffer it could not merge: `configEditRecoveryDir` under the user data root. */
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
  ) => Effect.Effect<void, ConfigWriteConflictError | ERead | EWrite, RRead>;
}

const SET_ATTEMPTS = 3;

const symlinkRefusal = (store: ConfigStore<unknown, unknown, unknown, unknown, unknown>, verb: WriteVerb) =>
  new NotImplementedError({
    message: `\`${store.command} ${verb}\` does not write through the symbolic link at ${store.file}.`,
    commandId: store.commandId,
    remediation: `Edit the file the link points to directly, or replace the link at ${store.file} with a regular file.`,
  });

// An `edit` never surfaces this: it merges again, then keeps the buffer in a recovery file.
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

// An edit merges again when the file changes once more while the merged text validates.
const EDIT_ATTEMPTS = 3;

type EditRefusal = "overlap" | "changing";

/** Keep the edited buffer owner-only under the recovery directory and return its path. */
const keepEditedBuffer = Effect.fnUntraced(function* <ERead, EWrite, ELock, RRead, RLock>(
  store: ConfigStore<ERead, EWrite, ELock, RRead, RLock>,
  content: string,
) {
  const dir = yield* store.recoveryDir;
  const stamp = DateTime.formatIso(yield* DateTime.now).replaceAll(":", "-");
  const file = join(dir, `${stamp}-${randomUUID().slice(0, 8)}-${basename(store.file).replace(/^\.+/u, "")}`);
  const kept = yield* PrivateFileAccessService.pipe(
    Effect.flatMap((access) =>
      Effect.tryPromise(() => mkdir(dir, { recursive: true, mode: 0o700 })).pipe(
        Effect.andThen(
          Effect.scoped(
            writeFileAtomicScoped(file, content, {
              mode: 0o600,
              privateFileAccess: access.enforce,
              createOnly: true,
            }),
          ),
        ),
      ),
    ),
    Effect.provide(PrivateFileAccessService.layer),
    Effect.as(file),
    Effect.catch((cause) => Effect.succeed({ unsaved: cause })),
  );
  return kept;
});

const refuseEdit = Effect.fnUntraced(function* <ERead, EWrite, ELock, RRead, RLock>(
  store: ConfigStore<ERead, EWrite, ELock, RRead, RLock>,
  content: string,
  refusal: EditRefusal,
) {
  const kept = yield* keepEditedBuffer(store, content);
  const message =
    refusal === "overlap"
      ? `Your edits overlap changes made to the ${store.label} while the editor was open, so nothing was saved.`
      : `The ${store.label} kept changing while your edits were saved, so nothing was saved.`;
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
  type Saved = EditRefusal | (A & { readonly merged: boolean });
  const once = readStore(store, "edit").pipe(
    Effect.flatMap((current) => {
      const attempt = attemptFor(store, current, "edit");
      if (configSnapshotsMatch(snapshot, current))
        return run({ ...attempt, edited }).pipe(
          Effect.map((outcome): Saved => ({ ...outcome, merged: false })),
        );
      return mergeConfigText({ base: opened, ours: buffer, theirs: attempt.text }).pipe(
        Effect.flatMap((merge) =>
          merge.kind === "conflict"
            ? Effect.succeed<Saved>("overlap")
            : run({ ...attempt, edited: { kind: "edited", content: merge.text } }).pipe(
                Effect.map((outcome): Saved => ({ ...outcome, merged: true })),
              ),
        ),
      );
    }),
  );
  const attempt = (remaining: number): typeof once =>
    once.pipe(
      Effect.catchIf(
        (error) => error instanceof ConfigWriteConflictError,
        () => (remaining <= 1 ? Effect.succeed<Saved>("changing") : attempt(remaining - 1)),
      ),
    );
  const saved = yield* options.dryRun ? once : store.withLock(attempt(EDIT_ATTEMPTS));
  if (saved === "overlap" || saved === "changing") return yield* refuseEdit(store, buffer, saved);
  return saved;
});
