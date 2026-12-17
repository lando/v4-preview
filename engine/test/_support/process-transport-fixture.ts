import { spyOn } from "bun:test";
import { Effect } from "effect";

export interface FixtureProcessOutput {
  readonly stdout: string | ReadableStream<Uint8Array>;
  readonly stderr?: string | ReadableStream<Uint8Array>;
  readonly exitCode?: number;
  readonly finished?: Promise<number>;
  readonly kill?: () => void;
}

type ProcessOutput = (
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
) => FixtureProcessOutput;

type FixtureSpawnOptions = { readonly env?: Readonly<Record<string, string | undefined>> };

const mockProcess = (output: ProcessOutput) => {
  const spawn = (
    input: string[] | (FixtureSpawnOptions & { readonly cmd: string[] }),
    options?: FixtureSpawnOptions,
  ) => {
    const argv = Array.isArray(input) ? input : input.cmd;
    const env = (Array.isArray(input) ? options : input)?.env ?? {};
    const pipe = (text: string | ReadableStream<Uint8Array>) =>
      typeof text === "string"
        ? new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(text));
              controller.close();
            },
          })
        : text;
    const result = output(argv, env);
    let exitCode = result.finished === undefined ? (result.exitCode ?? 0) : null;
    const exited =
      result.finished?.then((code) => {
        exitCode = code;
        return code;
      }) ?? Promise.resolve(result.exitCode ?? 0);
    return {
      stdout: pipe(result.stdout),
      stderr: pipe(result.stderr ?? ""),
      stdin: undefined,
      get exitCode() {
        return exitCode;
      },
      signalCode: null,
      exited,
      kill:
        result.kill ??
        (() => {
          throw new Error("Unexpected cancellation of process fixture");
        }),
    };
  };
  // The fixture only models the piped child fields consumed by ProcessRunner.
  return spyOn(Bun, "spawn").mockImplementation(spawn as typeof Bun.spawn);
};

export const withFixtureProcess = <A, E, R>(effect: Effect.Effect<A, E, R>, output: ProcessOutput) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mockProcess(output)),
    () => effect,
    (spawn) => Effect.sync(() => spawn.mockRestore()),
  );
