import { ProcessExecError } from "@lando/sdk/errors";
import type { ProcessRunner, ProcessSpawnOptions, ProcessStreamEvent } from "@lando/sdk/services";
import { Effect, Stream } from "effect";

export const hostGitRunner = (host: NodeJS.ProcessEnv = process.env): ProcessRunner["Service"] => {
  const streamWithExit = (
    request: ProcessSpawnOptions,
  ): ReturnType<ProcessRunner["Service"]["streamWithExit"]> => {
    const failure = (cause: unknown) =>
      new ProcessExecError({
        message: cause instanceof Error ? cause.message : String(cause),
        cmd: request.cmd,
        remediation: "Install Git and ensure it is on PATH.",
      });
    return Stream.unwrap(
      Effect.gen(function* () {
        const child = yield* Effect.acquireRelease(
          Effect.try({
            try: () =>
              Bun.spawn([request.cmd, ...request.args], {
                ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
                env: {
                  ...(request.replaceEnv === true
                    ? {}
                    : Object.fromEntries(
                        Object.entries(host).filter(([key]) => !request.unsetEnv?.includes(key)),
                      )),
                  ...request.env,
                },
                stdin:
                  request.stdinStream !== undefined
                    ? "pipe"
                    : typeof request.stdin === "string"
                      ? Buffer.from(request.stdin)
                      : (request.stdin ?? null),
                stdout: "pipe",
                stderr: "pipe",
                ...(request.signal === undefined ? {} : { signal: request.signal }),
              }),
            catch: failure,
          }),
          (child) =>
            Effect.promise(async () => {
              if (child.exitCode === null) child.kill("SIGKILL");
              await child.exited;
            }),
        );
        const input = request.stdinStream;
        const sink = child.stdin;
        const feeding =
          input === undefined || sink === undefined || typeof sink === "number"
            ? Promise.resolve()
            : (async () => {
                try {
                  for await (const bytes of input) {
                    if (child.exitCode !== null) break;
                    sink.write(bytes);
                    await sink.flush();
                  }
                } finally {
                  await sink.end();
                }
              })();
        // A child can reject the input and exit before the output stream reaches the exit event.
        const fed = feeding.then(
          () => undefined,
          (cause: unknown) => failure(cause),
        );
        const read = (kind: "stdout" | "stderr") =>
          Stream.fromReadableStream({ evaluate: () => child[kind], onError: failure }).pipe(
            Stream.map((chunk): ProcessStreamEvent => ({ kind, chunk })),
          );
        return Stream.concat(
          Stream.merge(read("stdout"), read("stderr")),
          Stream.fromEffect(
            Effect.tryPromise({
              try: async () => {
                const [exitCode, inputFailure] = await Promise.all([child.exited, fed]);
                if (exitCode === 0 && inputFailure !== undefined) throw inputFailure;
                return { exitCode };
              },
              catch: failure,
            }),
          ),
        );
      }),
    );
  };
  return {
    run: (request) =>
      Effect.gen(function* () {
        const stdout: Uint8Array[] = [];
        const stderr: Uint8Array[] = [];
        let exitCode = -1;
        yield* streamWithExit(request).pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if ("exitCode" in event) exitCode = event.exitCode;
              else (event.kind === "stdout" ? stdout : stderr).push(event.chunk);
            }),
          ),
        );
        return {
          exitCode,
          stdout: Buffer.concat(stdout).toString(),
          stderr: Buffer.concat(stderr).toString(),
        };
      }),
    stream: (request) => streamWithExit(request).pipe(Stream.filter((event) => "kind" in event)),
    streamWithExit,
  };
};
