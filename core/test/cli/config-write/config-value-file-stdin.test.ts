import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { Cause, Effect, Exit } from "effect";
import { resolveConfigSetValue } from "../../../src/cli/commands/config-value-file.ts";
import { CliInvocation } from "../../../src/runtime/invocation-context.ts";

// The parent writes and closes stdin before letting the child resolve the value.
const readHostValue = async (io: "stdio" | "spread" | "buffered", payload: string) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
        import { fstatSync } from "node:fs";
        import { createBufferedRendererIO } from "@lando/renderer/io";
        import { Effect } from "effect";
        import { resolveConfigSetValue } from "./core/src/cli/commands/config-value-file.ts";
        import { CliInvocation, processInvocationContext } from "./core/src/runtime/invocation-context.ts";
        const context = processInvocationContext();
        const mode = process.argv.at(-1);
        const io = mode === "buffered" ? createBufferedRendererIO() : mode === "spread" ? { ...context.io } : context.io;
        process.once("message", async () => {
          process.disconnect();
          const before = process.platform === "win32" ? undefined : fstatSync(0, { bigint: true });
          const result = await Effect.runPromise(resolveConfigSetValue(
            {},
            { command: "app:config:set", label: "app:config", subcommand: "set", key: "name", valueFile: "-" },
          ).pipe(Effect.provideService(CliInvocation, { ...context, io }), Effect.result));
          if (before !== undefined) {
            const after = fstatSync(0, { bigint: true });
            if (after.dev !== before.dev || after.ino !== before.ino) throw new Error("stdin was replaced");
          }
          console.log(JSON.stringify(result));
        });
      `,
      io,
    ],
    {
      cwd: resolve(import.meta.dirname, "../../../.."),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      ipc: () => {},
      signal: AbortSignal.timeout(5_000),
    },
  );
  await child.stdin.write(payload);
  await child.stdin.end();
  child.send("read");
  const stdout = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  return JSON.parse(stdout);
};

test.each([
  ["stdio", "first\nsecond\r\n", "first\nsecond"],
  ["spread", "first\nsecond\r\n", "first\nsecond"],
  ["buffered", "first\nsecond\r\n", "first\nsecond"],
] as const)("reads a closed pipe through %s host IO", async (io, text, expected) => {
  const result = await readHostValue(io, text);
  expect(result).toMatchObject({ _tag: "Success", success: { value: expected, redactValue: true } });
});

test("rejects a closed stdin pipe with no value bytes", async () => {
  const result = await readHostValue("stdio", "");
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "empty-content" },
  });
});

const readStdin = (stream: ReadableStream<Uint8Array>) =>
  resolveConfigSetValue(
    {},
    { command: "app:config:set", label: "app:config", subcommand: "set", key: "name", valueFile: "-" },
  ).pipe(
    Effect.provideService(CliInvocation, {
      cwd: process.cwd(),
      env: {},
      io: { ...createBufferedRendererIO(), stdin: stream },
      setExitCode: () => {},
    }),
  );

test("assembles chunks, including a split UTF-8 rune and CRLF, up to EOF", async () => {
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Uint8Array.of(0xc3));
      controller.enqueue(Uint8Array.of(0xa9, 0x0d));
      controller.enqueue(Uint8Array.of(0x0a));
      controller.close();
    },
  });
  expect(await Effect.runPromise(readStdin(input))).toMatchObject({ value: "é", redactValue: true });
});

test("an unreadable stdin fails without echoing the underlying cause", async () => {
  const input = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error("do-not-echo-stdin"));
    },
  });
  const result = await Effect.runPromise(readStdin(input).pipe(Effect.result));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "unreadable" },
  });
  expect(JSON.stringify(result)).not.toContain("do-not-echo-stdin");
});

test("rejects oversize stdin and stops reading without waiting for EOF", async () => {
  const cancelled = Promise.withResolvers<void>();
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(1_048_582).fill(0x78));
    },
    cancel() {
      cancelled.resolve();
    },
  });
  const result = await Effect.runPromise(readStdin(input).pipe(Effect.result));
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CommandInputValidationError", field: "value-file", reason: "too-large" },
  });
  await cancelled.promise;
  expect(input.locked).toBe(false);
});

test("interrupting a pending stdin read discards partial input and cancels the reader", async () => {
  const waiting = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const input = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controller.enqueue(new TextEncoder().encode("partial"));
      },
      pull() {
        waiting.resolve();
      },
      cancel() {
        cancelled.resolve();
      },
    },
    { highWaterMark: 0 },
  );
  const controller = new AbortController();
  const running = Effect.runPromiseExit(readStdin(input), { signal: controller.signal });
  await waiting.promise;
  controller.abort();
  const exit = await running;
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  await cancelled.promise;
  expect(input.locked).toBe(false);
});
