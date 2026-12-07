import { lstat } from "node:fs/promises";
import { ConfigWriteConflictError, NotImplementedError, isErrnoCode } from "@lando/sdk/errors";
import { Effect } from "effect";
import type { EditorRunResult } from "./editor.ts";
import {
  type ConfigSnapshot,
  configSnapshotText,
  configSnapshotsMatch,
  publishIfUnchanged,
  readConfigSnapshotBytes,
} from "./publish.ts";

/** One config document's file and failure mapping, shared by its write verbs. */
interface ConfigStoreFields<ERead, EWrite, RRead> {
  readonly file: string;
  /** The command family users run, for example `lando app:config`. */
  readonly command: string;
  readonly commandId: string;
  /** What the file is in messages, for example `app Landofile`. */
  readonly label: string;
  /** Checks that must hold before every read and again before publishing. */
  readonly ready: Effect.Effect<void, ERead, RRead>;
  readonly readFailure: (cause: unknown) => ERead;
  readonly writeFailure: (cause: unknown) => EWrite;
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

// A set or unset re-reads and re-applies when another program changed the file while it validated.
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
    message:
      verb === "edit"
        ? `The ${store.label} changed while the editor was open.`
        : `The ${store.label} kept changing during \`${store.command} ${verb}\`.`,
    remediation:
      verb === "edit"
        ? `Run \`${store.command} edit\` again and apply your changes to the current file.`
        : `Retry \`${store.command} ${verb}\` once nothing else is writing ${store.file}.`,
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

/** One `edit`: the text the editor opened and what it returned, with a writer bound to that text. */
export interface ConfigEditAttempt<ERead, EWrite, RRead> extends ConfigWriteAttempt<ERead, EWrite, RRead> {
  readonly edited: EditorRunResult | undefined;
}

/**
 * Run one `edit`. The editor runs without the store's lock so other writers aren't blocked while
 * someone types; saving takes the lock and refuses a buffer opened on bytes that have since changed.
 */
export const editConfig = <A, E, R, ERead, EWrite, ELock, RRead, RLock>(
  store: ConfigStore<ERead, EWrite, ELock, RRead, RLock>,
  options: {
    readonly dryRun: boolean;
    readonly openEditor: ((text: string) => Promise<EditorRunResult>) | undefined;
  },
  run: (attempt: ConfigEditAttempt<ERead, EWrite, RRead>) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const snapshot = yield* readStore(store, "edit");
    const attempt = attemptFor(store, snapshot, "edit");
    const { openEditor } = options;
    const edited =
      openEditor === undefined ? undefined : yield* Effect.promise(() => openEditor(attempt.text));
    const save = run({ ...attempt, edited });
    if (edited?.kind !== "edited") return yield* save;
    const checked = readStore(store, "edit").pipe(
      Effect.filterOrFail(
        (current) => configSnapshotsMatch(snapshot, current),
        () => conflict(store, "edit"),
      ),
      Effect.andThen(save),
    );
    return yield* options.dryRun ? checked : store.withLock(checked);
  });
