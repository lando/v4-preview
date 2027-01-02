import { constants } from "node:fs";
import { lstat, mkdir, open } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { displaySource } from "@lando/redaction/source-url";
import { mapFailures, mapStreamFailures } from "@lando/sdk/command-result";
import { errnoCode } from "@lando/sdk/errno";
import type { ProcessExecError, ProcessTimeoutError } from "@lando/sdk/errors";
import { createRedactor } from "@lando/sdk/secrets";
import type { ProcessRunner, ProcessSpawnOptions } from "@lando/sdk/services";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import type { StageDirectory } from "@lando/state-store/stage-claims";
import { Effect, Stream } from "effect";
import type { GlobalConfigEnvironment } from "./repository.ts";
import { GitRepositoryError, repositoryError } from "./repository-error.ts";
import { gitStages, prepareGitStaging } from "./staging.ts";

type InertGitHostInput = {
  readonly runner: ProcessRunner["Service"];
  readonly environment: GlobalConfigEnvironment;
  readonly stagingDirectory: string;
  readonly privateFileAccess: PrivateFileAccess;
};

const securedStagingDirectory = Symbol("securedStagingDirectory");

export class InertGitHost {
  readonly runner: ProcessRunner["Service"];
  readonly environment: GlobalConfigEnvironment;
  readonly [securedStagingDirectory]: StageDirectory;

  private constructor(input: InertGitHostInput, directory: StageDirectory) {
    this.runner = input.runner;
    this.environment = input.environment;
    // The unexported symbol travels with a structural spread without letting it replace the path.
    this[securedStagingDirectory] = directory;
  }

  static make(input: InertGitHostInput): Effect.Effect<InertGitHost, GitRepositoryError> {
    return prepareGitStaging(input.privateFileAccess, input.stagingDirectory).pipe(
      Effect.map((directory) => new InertGitHost(input, directory)),
    );
  }
}

export const makeInertGitHost = InertGitHost.make;

type Input = Pick<ProcessSpawnOptions, "stdin" | "stdinStream">;
type GitCommand = (args: readonly string[], input?: Input) => ProcessSpawnOptions;
export type Git = ReturnType<typeof command>;

const GIT_DEADLINE_MS = 600_000;
const gitPathEscapes: Readonly<Partial<Record<number, string>>> = {
  7: "\\a",
  8: "\\b",
  9: "\\t",
  10: "\\n",
  11: "\\v",
  12: "\\f",
  13: "\\r",
  34: '\\"',
  92: "\\\\",
};

export const alternateObjects = (commonDir: string) =>
  JSON.stringify(join(commonDir, "objects").split(sep).join("/"));

export const oid = (text: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(text);
export const nulFields = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1").split("\0").slice(0, -1);
export const nulBytes = (fields: readonly string[]) =>
  Buffer.from(fields.length === 0 ? "" : `${fields.join("\0")}\0`, "latin1");
export const utf8 = (text: string) => Buffer.from(text, "latin1").toString("utf8");
export const displayGitPath = (rawLatin1: string): string => {
  const decoded = utf8(rawLatin1);
  if (!decoded.startsWith('"') && Buffer.from(decoded).toString("latin1") === rawLatin1) return decoded;

  let quoted = '"';
  for (const char of rawLatin1) {
    const byte = char.charCodeAt(0);
    quoted +=
      gitPathEscapes[byte] ?? (byte >= 32 && byte < 127 ? char : `\\${byte.toString(8).padStart(3, "0")}`);
  }
  return `${quoted}"`;
};
export const pathBytes = (root: string, path: string) =>
  sep === "\\"
    ? join(root, utf8(path))
    : Buffer.concat([Buffer.from(`${root}/`), Buffer.from(path, "latin1")]);

export const gitFs = <A>(
  read: (signal: AbortSignal) => Promise<A>,
  message: string,
  reason: GitRepositoryError["reason"] = "git-failed",
) => Effect.tryPromise({ try: read, catch: (cause) => gitFileError(cause, message, reason) });

export const gitFileError = (
  cause: unknown,
  message: string,
  reason: GitRepositoryError["reason"] = "git-failed",
) => {
  if (cause instanceof GitRepositoryError) return cause;
  const code = errnoCode(cause);
  const hostFailure = /^(?:ENOSPC|EDQUOT|EACCES|EPERM|EROFS|EIO)$/u.test(code ?? "");
  return repositoryError(
    hostFailure ? "git-failed" : reason,
    code === undefined ? message : `${message} (${code})`,
  );
};

export const optionalStat = (path: string | Buffer) =>
  lstat(path, { bigint: true }).catch((cause: unknown) => {
    if (cause instanceof Error && "code" in cause && (cause.code === "ENOENT" || cause.code === "ENOTDIR"))
      return undefined;
    throw cause;
  });

const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export const readSmallText = (path: string) =>
  gitFs(async () => {
    const info = await optionalStat(path);
    if (info?.isFile() !== true) return undefined;
    const handle = await open(path, openFlags);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev) return undefined;
      const buffer = Buffer.alloc(1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer
        .subarray(0, bytesRead)
        .toString("utf8")
        .replace(/[\r\n]+$/u, "");
    } finally {
      await handle.close();
    }
  }, "Could not read the worktree's Git metadata.");

export const stagePath = (host: InertGitHost, kind: "session" | "bundle" | "patch") =>
  gitStages.reserve(host[securedStagingDirectory], `git-${kind}`).pipe(
    mapFailures((error) => {
      const code = errnoCode(error.cause);
      return repositoryError(
        "git-failed",
        `Could not claim a private Git staging path${code === undefined ? "" : ` (${code})`}.`,
      );
    }),
  );

const redactDiagnostic = createRedactor("secrets").redactString;

/** What Git says last, after the line that names the object and its fault. */
const gitSummary =
  /^(?:fatal|error): (?:fsck error in packed object|revision walk setup failed|pack-objects died)$/u;

export const gitExitError = (
  result: { readonly stderr: string; readonly exitCode: number | undefined },
  message: string,
  reason: GitRepositoryError["reason"] = "git-failed",
) => {
  const lines = Bun.stripANSI(result.stderr).split(/\r\n?|\n/u);
  const meaningful = lines
    .map((line) => line.replace(/[\p{Cc}\p{Cf}]/gu, "").trim())
    .filter((line) => line !== "" && !line.startsWith("hint:") && !gitSummary.test(line));
  const hostFailure = meaningful.findLast((line) =>
    /(?:no space left on device|disk quota exceeded|read-only file system|permission denied|input\/output error)/iu.test(
      line,
    ),
  );
  // Git can follow its error with several lines of advice.
  const line =
    hostFailure ?? meaningful.findLast((text) => /^(?:fatal|error): /u.test(text)) ?? meaningful.at(-1);
  const detail =
    line === undefined
      ? result.exitCode === undefined
        ? ""
        : `Exit code ${result.exitCode}.`
      : redactDiagnostic(displaySource(line)).slice(0, 400);
  return repositoryError(
    hostFailure === undefined ? reason : "git-failed",
    detail === "" ? message : `${message} ${detail}`,
  );
};

const processFailure = (error: ProcessExecError | ProcessTimeoutError): GitRepositoryError => {
  switch (error._tag) {
    case "ProcessTimeoutError":
      return repositoryError("git-failed", "Git did not finish in time.");
    case "ProcessExecError":
      return gitExitError(
        { stderr: error.message, exitCode: undefined },
        "Git could not complete the requested operation.",
      );
  }
};
const command = (host: InertGitHost, request: GitCommand) => ({
  run: (args: readonly string[], input?: Input) =>
    host.runner.run(request(args, input)).pipe(mapFailures(processFailure)),
  stream: (args: readonly string[], input?: Input) =>
    host.runner
      .streamWithExit({ ...request(args, input), capture: false })
      .pipe(mapStreamFailures(processFailure)),
});

export const openInertGit = Effect.fnUntraced(function* (host: InertGitHost) {
  const directory = yield* stagePath(host, "session");
  yield* Effect.uninterruptible(
    gitFs(() => mkdir(directory, { mode: 0o700 }), "Could not create the private Git directory."),
  );
  const { PATH, SystemRoot } = host.environment;
  const cmd = Bun.which("git", { PATH, cwd: directory });
  if (cmd === null || !isAbsolute(cmd))
    return yield* repositoryError("git-unavailable", "An absolute path to host Git could not be found.");
  const env = {
    PATH,
    HOME: directory,
    XDG_CONFIG_HOME: join(directory, "xdg"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ADVICE: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: ":",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_GRAFT_FILE: join(directory, "no-grafts"),
    GIT_LITERAL_PATHSPECS: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
    ...(SystemRoot === undefined ? {} : { SystemRoot }),
  };
  const git = (selectors: Readonly<Record<string, string>> = {}) =>
    command(host, (args, input) => ({
      cmd,
      args: [
        "--no-pager",
        "-c",
        `core.hooksPath=${join(directory, "no-hooks")}`,
        "-c",
        "core.fsmonitor=",
        "-c",
        "core.commitGraph=false",
        "-c",
        "core.warnAmbiguousRefs=false",
        "-c",
        "maintenance.auto=false",
        "-c",
        "gc.auto=0",
        ...args,
      ],
      cwd: directory,
      capture: true,
      replaceEnv: true,
      env: { ...env, ...selectors },
      ...input,
      timeoutMs: GIT_DEADLINE_MS,
    }));
  return { directory, git };
});

export const gitOutput = Effect.fnUntraced(function* (
  git: Git,
  args: readonly string[],
  input?: Input,
  reason?: GitRepositoryError["reason"],
) {
  const result = yield* git.run(args, input);
  if (result.exitCode !== 0)
    return yield* gitExitError(result, "Git could not complete the requested operation.", reason);
  return result.stdout;
});

const drain = Effect.fnUntraced(function* (
  events: ReturnType<Git["stream"]>,
  limit: number,
  consume: (bytes: Uint8Array) => Effect.Effect<unknown, GitRepositoryError>,
) {
  let exitCode: number | undefined;
  let bytes = 0;
  let stderr = Buffer.alloc(0);
  yield* events.pipe(
    Stream.runForEach((event) => {
      if ("exitCode" in event) {
        exitCode = event.exitCode;
        return Effect.void;
      }
      if (event.kind === "stderr") {
        const tail = event.chunk.subarray(-16_384);
        stderr = Buffer.concat([stderr, tail]).subarray(-16_384);
        return Effect.void;
      }
      bytes += event.chunk.byteLength;
      return bytes > limit
        ? Effect.fail(repositoryError("too-large", "Git output exceeded the byte limit."))
        : consume(event.chunk);
    }),
  );
  return { exitCode, bytes, stderr: stderr.toString("utf8") };
});

export const gitBytes = Effect.fnUntraced(function* (
  git: Git,
  args: readonly string[],
  input?: Input,
  reason?: GitRepositoryError["reason"],
) {
  const chunks: Uint8Array[] = [];
  // Git can exit successfully after warning that it skipped unreadable data.
  const result = yield* drain(git.stream(args, input), 64 * 1024 * 1024, (chunk) =>
    Effect.sync(() => chunks.push(chunk)),
  );
  if (result.exitCode !== 0 || result.stderr !== "")
    return yield* gitExitError(result, "Git could not verify all the requested data.", reason);
  return Buffer.concat(chunks, result.bytes);
});

/** Read output of any size one line at a time. Ids and ref names only: the text is decoded as Latin-1. */
export const gitLines = Effect.fnUntraced(function* (
  git: Git,
  args: readonly string[],
  input: Input,
  onLine: (line: string) => void,
) {
  let rest = "";
  const result = yield* drain(git.stream(args, input), Number.POSITIVE_INFINITY, (chunk) =>
    Effect.sync(() => {
      const lines = (rest + Buffer.from(chunk).toString("latin1")).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) onLine(line);
    }),
  );
  if (result.exitCode !== 0 || result.stderr !== "")
    return yield* gitExitError(result, "Git could not verify all the requested data.");
});

export const writeGitPayload = Effect.fnUntraced(function* (
  source: ReturnType<Git["stream"]>,
  destination: { readonly path: string; readonly maxBytes: number },
  reason: GitRepositoryError["reason"],
) {
  const file = yield* Effect.acquireRelease(
    gitFs(() => open(destination.path, "wx", 0o600), "Could not open a private Git payload file."),
    (handle) => Effect.promise(() => handle.close()),
  );
  const hash = new Bun.CryptoHasher("sha256");
  const result = yield* drain(source, destination.maxBytes, (chunk) =>
    Effect.uninterruptible(
      gitFs(async () => {
        let at = 0;
        while (at < chunk.length) {
          const { bytesWritten } = await file.write(chunk, at, chunk.length - at);
          if (bytesWritten === 0) throw repositoryError("git-failed", "Could not write the Git payload.");
          at += bytesWritten;
        }
        hash.update(chunk);
      }, "Could not write the Git payload."),
    ),
  );
  if (result.exitCode !== 0)
    return yield* gitExitError(result, "Git did not produce a complete payload.", reason);
  return { path: destination.path, bytes: result.bytes, sha256: hash.digest("hex") };
});
