import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { Logger } from "@lando/sdk/services";
import { Effect } from "effect";

import { makeLandoRuntime } from "../../src/runtime/layer.ts";

type CapturedStreams = {
  readonly stdout: ReadonlyArray<string>;
  readonly stderr: ReadonlyArray<string>;
};

const collectWrite = (chunks: Array<string>): typeof process.stdout.write => {
  const write = (chunk: unknown, encodingOrCb?: unknown, cb?: unknown): boolean => {
    chunks.push(String(chunk));
    if (typeof encodingOrCb === "function") encodingOrCb();
    if (typeof cb === "function") cb();
    return true;
  };
  return write as typeof process.stdout.write;
};

const captureStreams = async (run: () => Promise<void>): Promise<CapturedStreams> => {
  const stdout: Array<string> = [];
  const stderr: Array<string> = [];
  const previousStdout = process.stdout.write;
  const previousStderr = process.stderr.write;
  const previousError = console.error;
  const previousInfo = console.info;
  const previousWarn = console.warn;
  const previousDebug = console.debug;
  process.stdout.write = collectWrite(stdout);
  process.stderr.write = collectWrite(stderr);
  console.info = (...args: ReadonlyArray<unknown>) => {
    stdout.push(args.map(String).join(" "));
  };
  console.warn = (...args: ReadonlyArray<unknown>) => {
    stderr.push(args.map(String).join(" "));
  };
  console.error = (...args: ReadonlyArray<unknown>) => {
    stderr.push(args.map(String).join(" "));
  };
  console.debug = (...args: ReadonlyArray<unknown>) => {
    stderr.push(args.map(String).join(" "));
  };
  try {
    await run();
    return { stdout, stderr };
  } finally {
    process.stdout.write = previousStdout;
    process.stderr.write = previousStderr;
    console.error = previousError;
    console.info = previousInfo;
    console.warn = previousWarn;
    console.debug = previousDebug;
  }
};

const withStderrTty = async <T>(isTTY: boolean, run: () => Promise<T>): Promise<T> => {
  const descriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", {
    configurable: true,
    enumerable: true,
    value: isTTY,
  });
  try {
    return await run();
  } finally {
    if (descriptor === undefined) {
      Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: undefined });
    } else {
      Object.defineProperty(process.stderr, "isTTY", descriptor);
    }
  }
};

describe("makeLandoRuntime structured logging", () => {
  test("json renderer plus debug writes structured json lines on stderr", async () => {
    // Native TTY output uses writeSync(fd), so capture the actual descriptor,
    // not a patched process.stderr.write method.
    const child = Bun.spawn({
      cmd: [
        process.execPath,
        "--eval",
        `
        import { Effect } from "effect";
        import { Logger } from "@lando/sdk/services";
        import { makeLandoRuntime } from "./core/src/runtime/layer.ts";
        Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: true });
        await Effect.runPromise(
          Effect.flatMap(Logger, (logger) => logger.debug("json-debug-marker")).pipe(
            Effect.provide(makeLandoRuntime({ bootstrap: "minimal", renderer: "json", logLevel: "debug" })),
          ),
        );
      `,
      ],
      cwd: resolve(import.meta.dirname, "../../.."),
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderrText] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode).toBe(0);

    const markerLine = stderrText.split("\n").find((line) => line.includes("json-debug-marker"));
    expect(markerLine).toBeDefined();
    expect(JSON.parse(markerLine ?? "")).toMatchObject({ message: "json-debug-marker", level: "DEBUG" });
    expect(stdout).not.toContain("json-debug-marker");
  });

  test("non-json renderer plus debug uses pretty TTY stderr", async () => {
    const captured = await withStderrTty(true, () =>
      captureStreams(() =>
        Effect.runPromise(
          Effect.flatMap(Logger, (logger) => logger.debug("pretty-debug-marker")).pipe(
            Effect.provide(makeLandoRuntime({ bootstrap: "minimal", renderer: "lando", logLevel: "debug" })),
          ),
        ),
      ),
    );

    const stderrText = captured.stderr.join("");
    expect(stderrText).toContain("pretty-debug-marker");
    expect(stderrText).not.toContain('"logLevel"');
    expect(captured.stdout.join("")).not.toContain("pretty-debug-marker");
  });
});
