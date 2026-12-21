import { ProcessExecError } from "@lando/sdk/errors";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect, Stream } from "effect";

export const hostGitRunner = (host: NodeJS.ProcessEnv = process.env): ProcessRunner["Service"] => ({
  run: (request) =>
    Effect.tryPromise({
      try: async (signal) => {
        const filtered = Object.fromEntries(
          Object.entries(host).filter(([key]) => !request.unsetEnv?.includes(key)),
        );
        const child = Bun.spawn([request.cmd, ...request.args], {
          ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
          env: {
            ...(request.replaceEnv === true ? {} : filtered),
            ...request.env,
          },
          stdin:
            typeof request.stdin === "string"
              ? new TextEncoder().encode(request.stdin)
              : (request.stdin ?? null),
          stdout: "pipe",
          stderr: "pipe",
          signal,
        });
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return { exitCode, stdout, stderr };
      },
      catch: (cause) =>
        new ProcessExecError({
          message: cause instanceof Error ? cause.message : String(cause),
          cmd: request.cmd,
          remediation: "Install Git and ensure it is on PATH.",
        }),
    }),
  stream: () => Stream.empty,
  streamWithExit: () => Stream.empty,
});
