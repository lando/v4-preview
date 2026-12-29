import { mountedFileBytes } from "@lando/landofile/candidate-root";
import { mapFailures } from "@lando/sdk/command-result";
import { FileIoError, FileNotFoundError, isErrnoCode } from "@lando/sdk/errors";
import type { FileSystemError } from "@lando/sdk/services";
import { Cache, Context, Deferred, Duration, Effect } from "effect";
import { readHostFile } from "../project-approval/host-files.ts";
import { CurrentOperationScope } from "../runtime/operation-scope.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { mapFileError } from "../services/file-system.ts";

/** What one open file held, and where that file really is. */
export interface EnvFileContent {
  readonly text: string;
  readonly location: string;
}

const NOTICE = Duration.seconds(3);
const LIMIT = Duration.seconds(60);

/**
 * Fail when a named pipe gives nothing for too long. A pipe has nothing to read until another program writes
 * it, and that program can be waiting for the user, so say so well before.
 */
const pipeLimit = Effect.fnUntraced(function* (path: string): Effect.fn.Return<never, FileIoError> {
  yield* Effect.sleep(NOTICE);
  yield* publishCommandWarnings([
    {
      code: "LANDO_ENV_FILE_WAITING",
      message: `Lando is waiting for the env file ${path}. It is a named pipe, and no program has written it yet.`,
      remediation: "Unlock the password manager that writes it, or start the program that does.",
      context: { file: path },
    },
  ]);
  yield* Effect.sleep(Duration.subtract(LIMIT, NOTICE));
  return yield* new FileIoError({
    message: `It is a named pipe, and no program finished writing it within ${Duration.toSeconds(LIMIT)} seconds`,
    path,
    remediation: "Start the program that writes the env file, then run the command again.",
  });
});

const readEnvFile = Effect.fnUntraced(function* (
  path: string,
): Effect.fn.Return<EnvFileContent, FileSystemError> {
  const pipes = (yield* CurrentOperationScope)?.pipes;
  const before = pipes?.get(path);
  if (before !== undefined) return before;
  const pipeOpened = yield* Deferred.make<void>();
  const opened = () => Deferred.doneUnsafe(pipeOpened, Effect.void);
  const read = Effect.tryPromise({
    try: async (signal): Promise<EnvFileContent> => {
      const candidate = mountedFileBytes(path);
      const found =
        candidate === undefined
          ? await readHostFile(path, { pipe: { opened, signal } })
          : ({ kind: "content", content: candidate, location: path } as const);
      switch (found.kind) {
        case "content": {
          // Not only UTF-8: Windows PowerShell writes UTF-16.
          const content = { text: await new Blob([found.content]).text(), location: found.location };
          if ("pipe" in found && found.pipe) pipes?.set(path, content);
          return content;
        }
        case "not-a-file":
          throw new Error("It is not a file");
        case "refused":
          throw new Error("It changed while Lando opened it");
        default:
          return found satisfies never;
      }
    },
    catch: (cause) =>
      isErrnoCode(cause, "ENOENT")
        ? new FileNotFoundError({ message: `File not found: ${path}`, path, cause })
        : cause,
  }).pipe(mapFailures(mapFileError(path, "Unable to read the env file.")));
  return yield* Effect.raceFirst(read, Effect.andThen(Deferred.await(pipeOpened), pipeLimit(path)));
});

export const EnvFileReader = Context.Reference<typeof readEnvFile>("@lando/engine/EnvFileReader", {
  defaultValue: () => readEnvFile,
});

/** Run `effect` with each env file read at most once. */
export const withEnvFilesReadOnce = Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const reads = yield* Cache.make({
    capacity: Number.POSITIVE_INFINITY,
    lookup: yield* EnvFileReader,
  });
  return yield* Effect.provideService(effect, EnvFileReader, (path) => Cache.get(reads, path));
});
