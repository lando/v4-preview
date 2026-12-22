import { CommandResultEnvelope, StreamFrame } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

export const decodeInfoCliEnvelope = Schema.decodeUnknownSync(Schema.fromJsonString(CommandResultEnvelope), {
  onExcessProperty: "error",
});

const decodeStreamFrame = Schema.decodeUnknownSync(Schema.fromJsonString(StreamFrame), {
  onExcessProperty: "error",
});

/** The envelope of a live command's `--format=json` output: the terminal `result` frame, its last line. */
export const decodeResultFrameEnvelope = (text: string): CommandResultEnvelope => {
  const frame = decodeStreamFrame(text.trimEnd().split("\n").at(-1) ?? "");
  if (frame._tag !== "result") throw new Error(`The last frame is ${frame._tag}, not result:\n${text}`);
  return frame.envelope;
};

/**
 * Only a hung CLI should reach this. It leaves room for a first image pull plus the two minutes
 * Lando gives a cold database, so a failed start reports its own error instead of dying to SIGTERM.
 */
export const FIXTURE_CLI_TIMEOUT_MS = 300_000;

export const runFixtureCli = (
  command: readonly string[],
  cwd: string,
  env: Record<string, string | undefined> = process.env,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      Bun.spawn([...command], {
        cwd,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: FIXTURE_CLI_TIMEOUT_MS,
      }),
    ),
    (proc) =>
      Effect.promise(async () => {
        const [exitCode, stdout, stderr] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        return { exitCode, stdout, stderr };
      }),
    (proc) =>
      Effect.promise(async () => {
        if (proc.exitCode === null) proc.kill("SIGKILL");
        await proc.exited;
      }),
  );
