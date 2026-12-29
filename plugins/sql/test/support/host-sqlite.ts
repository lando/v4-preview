import { ProviderUnavailableError } from "@lando/sdk/errors";
import type { ProviderId } from "@lando/sdk/schema";
import type { EphemeralRunSpec } from "@lando/sdk/services";
import { Effect } from "effect";

const native = (args: readonly string[], stdin?: ReadableStream<Uint8Array>) =>
  Bun.spawn([...args], {
    ...(stdin === undefined ? {} : { stdin }),
    stdout: "pipe",
    stderr: "pipe",
  });

export const runHostSqlite = async (file: string, statement: string) => {
  const child = native(["sqlite3", "-bail", file, statement]);
  const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  return { code, value: stdout.trim(), stderr };
};

export const hostSqliteRunner = (providerId: ProviderId) => (spec: EphemeralRunSpec) => {
  const failure = (cause: unknown) =>
    new ProviderUnavailableError({
      message: "Could not run the SQLite test helper.",
      providerId,
      operation: "sqlite-checkpoint-lock-test",
      remediation: "Run with Linux sqlite3 and POSIX utilities.",
      cause,
    });
  return Effect.acquireUseRelease(
    Effect.try({
      try: () => {
        const translate = (input: string) =>
          (spec.binds ?? []).reduce((text, mount) => text.replaceAll(mount.target, mount.source), input);
        const stream = spec.stdinStream?.[Symbol.asyncIterator]();
        const stdin =
          stream === undefined
            ? undefined
            : new ReadableStream<Uint8Array>({
                async pull(controller) {
                  const chunk = await stream.next();
                  if (chunk.done === true) controller.close();
                  else
                    controller.enqueue(
                      new TextEncoder().encode(translate(new TextDecoder().decode(chunk.value))),
                    );
                },
                async cancel() {
                  await stream.return?.();
                },
              });
        // The fixture's paths already exist; older host SQLite shells lack the pinned helper's -ifexists.
        return native(spec.command.filter((arg) => arg !== "-ifexists").map(translate), stdin);
      },
      catch: failure,
    }),
    (child) =>
      Effect.tryPromise({
        try: async () => {
          const [exitCode, stdout, stderr] = await Promise.all([
            child.exited,
            child.stdout.text(),
            child.stderr.text(),
          ]);
          return { exitCode, stdout, stderr };
        },
        catch: failure,
      }),
    (child) =>
      Effect.promise(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        // Signalling the child does not release its SQLite lock; scope exit must wait for process exit.
        await child.exited;
      }),
  );
};
