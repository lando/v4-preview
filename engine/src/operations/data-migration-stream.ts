import { VolumeArchiveCompleteness } from "@lando/container-runtime/volume-archive-completeness";
import { mapStreamFailures } from "@lando/sdk/command-result";
import {
  type AppPlanBase,
  DATA_MIGRATION_NOTE_MARKER,
  DATA_MIGRATION_REASON_MARKER,
  type ServiceDataMigration,
  type VolumeMountPlan,
} from "@lando/sdk/schema";
import type {
  EphemeralBindMount,
  EphemeralRunSpec,
  ExecChunk,
  RuntimeProviderShape,
} from "@lando/sdk/services";
import { type Cause, Deferred, Effect, Queue, Stream } from "effect";

type MigrationSide = "dump" | "load";

/** Why a migration produced no complete data directory. The volume was not touched. */
export interface MigrationStreamFailure {
  readonly _tag: "MigrationStreamFailure";
  readonly side: MigrationSide;
  /** What the command said about it, if it kept to its contract. */
  readonly reason?: MigrationReport | undefined;
  readonly outOfSpace: boolean;
  /** The end of what the command wrote to standard error, not yet redacted. */
  readonly stderr: string;
  readonly exitCode?: number | undefined;
  readonly cause?: unknown;
}

const STDERR_LIMIT = 16 * 1024;

/**
 * One line a command wrote for Lando, not yet redacted. A server can have left an unfinished line in
 * front of it.
 */
export interface MigrationReport {
  readonly code: string;
  readonly detail: string;
}

const markers = { note: DATA_MIGRATION_NOTE_MARKER, reason: DATA_MIGRATION_REASON_MARKER };
const REPORT = new RegExp(`(${Object.values(markers).join("|")}) +(\\S+)(.*)`, "su");

const SPACE = /no space left on device/iu;

/** Reads a command's standard error line by line, however the runtime cuts it into chunks. */
const sideOutput = (side: MigrationSide, onNote: (note: MigrationReport) => void) => {
  const decoder = new TextDecoder();
  let stderr = "";
  let partial = "";
  let outOfSpace = false;
  let reason: MigrationReport | undefined;
  const readLine = (line: string) => {
    outOfSpace ||= SPACE.test(line);
    const [, marker, code, detail = ""] = REPORT.exec(line) ?? [];
    if (code === undefined) {
      // Only whole lines are kept: redaction does not recognize what is left of a cut secret. A line at
      // the limit may have lost its start, and goes too.
      const said = `${stderr}${line}\n`;
      stderr =
        said.length <= STDERR_LIMIT
          ? said
          : said.slice(said.indexOf("\n", said.length - STDERR_LIMIT - 1) + 1);
      return;
    }
    const report = { code, detail: detail.trim() };
    if (marker === markers.note) onNote(report);
    else reason = report;
  };
  /** Keeps a line without an end bounded, and a report in it from its start. */
  const bounded = (line: string) => {
    if (line.length <= STDERR_LIMIT) return line;
    const at = line.search(REPORT);
    outOfSpace ||= SPACE.test(line);
    return at === -1 ? line.slice(-STDERR_LIMIT) : line.slice(at, at + STDERR_LIMIT);
  };
  /** The last line needs no line break. */
  const end = () => {
    if (partial !== "") readLine(partial);
    partial = "";
  };
  return {
    write: (chunk: Uint8Array) => {
      const lines = `${partial}${decoder.decode(chunk, { stream: true })}`.split("\n");
      const rest = lines.pop() ?? "";
      for (const line of lines) readLine(line);
      partial = bounded(rest);
    },
    end,
    failure: (input: { readonly exitCode?: number; readonly cause?: unknown }): MigrationStreamFailure => {
      end();
      return {
        _tag: "MigrationStreamFailure",
        side,
        reason,
        outOfSpace,
        stderr,
        ...input,
      };
    },
  };
};

export interface MigrationStreamInput {
  readonly provider: Pick<RuntimeProviderShape, "runStream">;
  /** Whose secrets each command can print. The dump's plan also declares the data store. */
  readonly plan: Readonly<Record<MigrationSide, AppPlanBase>>;
  readonly mount: VolumeMountPlan;
  readonly migration: ServiceDataMigration;
  readonly image: Readonly<Record<MigrationSide, string>>;
  readonly env: Readonly<Record<string, string>>;
  /** The service's own files each command reads. */
  readonly binds: Readonly<Record<MigrationSide, readonly EphemeralBindMount[]>>;
  readonly onDumped: (bytes: number) => Effect.Effect<void>;
  readonly onDumpEnd: Effect.Effect<void>;
  /** Called for each note as it arrives. They count only once the data is in place. */
  readonly onNote: (note: MigrationReport) => void;
}

/**
 * The new data directory as a tar: the old server's dump, loaded by the new server. Ends successfully
 * only after both commands exited 0 and the archive reached its end marker, and the loader sees the end
 * of its input only after the dump exited 0, so neither a cut-off stream nor a killed command can pass
 * for a complete one. Only the dump mounts the volume. Closing the scope removes both containers.
 */
export const migrationArchive = (input: MigrationStreamInput) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { provider, plan, mount, migration, image, env, binds, onDumped, onDumpEnd, onNote } = input;
      const spec = (side: MigrationSide): EphemeralRunSpec => {
        const [entrypoint, ...command] = migration[side].command;
        return {
          owner: { app: plan[side].id, plan: plan[side] },
          image: image[side],
          entrypoint: [entrypoint],
          command,
          user: "0:0",
          env,
          ...(binds[side].length === 0 ? {} : { binds: binds[side] }),
          captureStdout: true,
          remove: true,
        };
      };
      const dump = sideOutput("dump", onNote);
      const load = sideOutput("load", onNote);
      const dumped = yield* Deferred.make<void, MigrationStreamFailure>();
      const pipe = yield* Queue.bounded<Uint8Array, Cause.Done>(8);
      let dumpExit: number | undefined;
      yield* provider.runStream({ ...spec("dump"), mounts: [{ ...mount, readOnly: false }] }).pipe(
        mapStreamFailures((cause) => dump.failure({ cause })),
        Stream.runForEach((chunk: ExecChunk) => {
          if (!("kind" in chunk)) {
            dumpExit = chunk.exitCode;
            return Effect.void;
          }
          if (chunk.kind === "stderr") return Effect.sync(() => dump.write(chunk.chunk));
          return onDumped(chunk.chunk.byteLength).pipe(Effect.andThen(Queue.offer(pipe, chunk.chunk)));
        }),
        Effect.andThen(
          Effect.suspend(() => {
            dump.end();
            return dumpExit === 0
              ? onDumpEnd.pipe(
                  Effect.andThen(Deferred.succeed(dumped, undefined)),
                  Effect.andThen(Queue.end(pipe)),
                )
              : Effect.fail(dump.failure(dumpExit === undefined ? {} : { exitCode: dumpExit }));
          }),
        ),
        // The pipe is left open on a failure: the loader must not take what it has for a whole dump.
        Effect.catchCause((cause) => Deferred.failCause(dumped, cause)),
        Effect.forkScoped,
      );
      let delivered = false;
      const stdinStream = yield* Stream.toAsyncIterableEffect(
        Stream.fromQueue(pipe).pipe(
          Stream.onEnd(
            Effect.sync(() => {
              delivered = true;
            }),
          ),
        ),
      );
      let loadExit: number | undefined;
      const archive = new VolumeArchiveCompleteness(mount.store);
      const loaded = provider.runStream({ ...spec("load"), stdinStream }).pipe(
        mapStreamFailures((cause) => load.failure({ cause })),
        Stream.flatMap((chunk): Stream.Stream<Uint8Array> => {
          if (!("kind" in chunk)) loadExit = chunk.exitCode;
          else if (chunk.kind === "stderr") load.write(chunk.chunk);
          else {
            archive.push(chunk.chunk);
            return Stream.make(chunk.chunk);
          }
          return Stream.empty;
        }),
      );
      const complete = Effect.gen(function* () {
        // A loader that ends before it was given the whole dump failed, whatever status it gave.
        if (loadExit !== 0 || !delivered)
          return yield* Effect.fail(load.failure(loadExit === undefined ? {} : { exitCode: loadExit }));
        // The runtime can close the stream early and still report that the command succeeded.
        const cut = archive.finish();
        if (cut !== undefined) return yield* Effect.fail(load.failure({ exitCode: loadExit, cause: cut }));
        load.end();
        return yield* Deferred.await(dumped);
      });
      const dumpFailed = Deferred.await(dumped).pipe(Effect.andThen(Effect.never));
      return Stream.concat(loaded, Stream.fromEffectDrain(complete)).pipe(Stream.interruptWhen(dumpFailed));
    }),
  );
