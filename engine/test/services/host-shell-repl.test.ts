import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { SecretNotFoundError, isErrnoCode } from "@lando/sdk/errors";
import { EventService, type LandoEvent, type ShellReplInput } from "@lando/sdk/services";
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Queue, Stream } from "effect";
import { hostShellEvaluatorArgv, runHostShellLine } from "../../src/services/host-shell-line";
import { runHostShellRepl as runHostShellReplWithPrivateFileAccess } from "../../src/services/host-shell-repl";
import { nextShellReplInput } from "../../src/services/host-shell-repl-protocol";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

type Chunk = string | Uint8Array;

const concatBytes = (chunks: ReadonlyArray<Chunk>): Uint8Array => {
  const encoded = chunks.map((chunk) =>
    typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk,
  );
  const bytes = new Uint8Array(encoded.reduce((size, chunk) => size + chunk.length, 0));
  let offset = 0;
  for (const chunk of encoded) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
};

const decodeText = (chunks: ReadonlyArray<Chunk>): string => new TextDecoder().decode(concatBytes(chunks));

const input = (...events: ReadonlyArray<ShellReplInput>): AsyncIterable<ShellReplInput> =>
  (async function* () {
    yield* events;
  })();

const replIo = (
  events: ReadonlyArray<ShellReplInput>,
  callbacks: {
    readonly stdout?: (chunk: string | Uint8Array) => void;
    readonly close?: () => void;
  } = {},
) => ({
  input: input(...events),
  writeStdout: callbacks.stdout ?? (() => {}),
  writeStderr: () => {},
  ...(callbacks.close === undefined ? {} : { close: callbacks.close }),
});

const runHostShellRepl = (spec: Parameters<typeof runHostShellReplWithPrivateFileAccess>[0]) =>
  runHostShellReplWithPrivateFileAccess(spec, ownerOnlyFileAccess);

const eventLayer = (events: LandoEvent[]) =>
  Layer.succeed(
    EventService,
    EventService.of({
      publish: (event: LandoEvent) => Effect.sync(() => events.push(event)),
      subscribe: () => Stream.empty,
      subscribeQueue: Queue.unbounded<never>(),
      waitFor: () => Effect.never,
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.never,
      query: () => Effect.succeed([]),
    }),
  );

/** Linux only: true when the process is gone or already exiting; otherwise kill it and return false. */
const killUnlessTerminating = async (pid: number): Promise<boolean> => {
  let terminating = true;
  try {
    // Read pending signals first: the kernel can consume SIGKILL as the task enters do_exit.
    const status = await Bun.file(`/proc/${pid}/status`).text();
    const stat = await Bun.file(`/proc/${pid}/stat`).text();
    const [state, , , , , , flags] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    terminating =
      state === "Z" ||
      state === "X" ||
      (Number(flags) & 0x4) !== 0 || // PF_EXITING
      [...status.matchAll(/^(?:SigPnd|ShdPnd):\t([0-9a-f]+)$/gim)].some(
        ([, mask]) => (BigInt(`0x${mask}`) & 0x100n) !== 0n,
      );
  } catch (cause) {
    if (!isErrnoCode(cause, "ESRCH") && !isErrnoCode(cause, "ENOENT")) throw cause;
  }
  if (!terminating) process.kill(pid, "SIGKILL");
  return terminating;
};

test("canonical redaction covers literal secrets in output, events, and history", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-redaction-"));
  const historyFile = join(root, "history");
  const events: LandoEvent[] = [];
  const stdout: Chunk[] = [];
  const redaction = makeRedactionService();
  await Effect.runPromise(redaction.registerValues(["topsecret"]));
  try {
    await Effect.runPromise(
      runHostShellRepl({
        historyFile,
        resolveSecret: () => Effect.die("secret not expected"),
        io: {
          input: input({ _tag: "line", line: "printf topsecret" }, { _tag: "eof" }),
          writeStdout: (chunk) => stdout.push(chunk),
          writeStderr: () => {},
        },
      }).pipe(
        Effect.provide(
          Layer.mergeAll(eventLayer(events), Layer.succeed(RedactionService, RedactionService.of(redaction))),
        ),
      ),
    );

    const terminal = decodeText(stdout);
    expect(terminal).toBe("[redacted]\n");
    expect(terminal).not.toContain("topsecret");
    const post = events.find((event) => event._tag === "post-shell-exec");
    expect(post).toMatchObject({ _tag: "post-shell-exec", stdout: "[redacted]", stderr: "" });
    expect(JSON.stringify(events)).not.toContain("topsecret");
    const history = await readFile(historyFile, "utf8");
    expect(history).toBe("printf [redacted]\n");
    expect(history).not.toContain("topsecret");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("registered secret stays masked when a secret-named ambient env value starts with its suffix", async () => {
  // Given: OPENCODE_PASSWORD's value starts with "t", a suffix of the registered "topsecret".
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-env-suffix-"));
  const historyFile = join(root, "history");
  const events: LandoEvent[] = [];
  const stdout: Chunk[] = [];
  const previous = process.env.OPENCODE_PASSWORD;
  process.env.OPENCODE_PASSWORD = "tXXXXXXXXXXXX";
  const redaction = makeRedactionService();
  await Effect.runPromise(redaction.registerValues(["topsecret"]));
  try {
    // When
    await Effect.runPromise(
      runHostShellRepl({
        historyFile,
        resolveSecret: () => Effect.die("secret not expected"),
        io: {
          input: input({ _tag: "line", line: "printf topsecret" }, { _tag: "eof" }),
          writeStdout: (chunk) => stdout.push(chunk),
          writeStderr: () => {},
        },
      }).pipe(
        Effect.provide(
          Layer.mergeAll(eventLayer(events), Layer.succeed(RedactionService, RedactionService.of(redaction))),
        ),
      ),
    );

    // Then
    const terminal = decodeText(stdout);
    expect(terminal).toBe("[redacted]\n");
    expect(terminal).not.toContain("topsecret");
    const post = events.find((event) => event._tag === "post-shell-exec");
    expect(post).toMatchObject({ _tag: "post-shell-exec", stdout: "[redacted]", stderr: "" });
    expect(JSON.stringify(events)).not.toContain("topsecret");
    const history = await readFile(historyFile, "utf8");
    expect(history).toBe("printf [redacted]\n");
    expect(history).not.toContain("topsecret");
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_PASSWORD;
    else process.env.OPENCODE_PASSWORD = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test.each([false, true])("resolved secret values stay authoritative with service=%s", async (service) => {
  // Given: "12" is filtered from plain redaction tokens but is a resolved secret value.
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-authoritative-"));
  const historyFile = join(root, "history");
  const events: LandoEvent[] = [];
  const stdout: Chunk[] = [];
  const stderr: Chunk[] = [];
  const eventEvents = eventLayer(events);
  const layers = service
    ? Layer.merge(eventEvents, Layer.succeed(RedactionService, RedactionService.of(makeRedactionService())))
    : eventEvents;
  try {
    // When
    await Effect.runPromise(
      runHostShellRepl({
        historyFile,
        resolveSecret: () => Effect.succeed("12"),
        io: {
          input: input({ _tag: "line", line: "printf '%s' 12 ${secret:TOKEN}" }, { _tag: "eof" }),
          writeStdout: (chunk) => stdout.push(chunk),
          writeStderr: (chunk) => stderr.push(chunk),
        },
      }).pipe(Effect.provide(layers)),
    );

    // Then
    expect(decodeText(stdout)).not.toContain("12");
    expect(decodeText(stdout)).toContain("[redacted]");
    expect(decodeText(stderr)).toBe("");
    const post = events.find((event) => event._tag === "post-shell-exec");
    expect(post).toMatchObject({
      _tag: "post-shell-exec",
      stdout: "[redacted][redacted]",
      stderr: "",
    });
    expect(JSON.stringify(events)).not.toContain("12");
    const history = await readFile(historyFile, "utf8");
    expect(history).toContain("[redacted]");
    expect(history).not.toContain("12");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("child output is value-only while events and history use complete-text redaction", async () => {
  // Given: an assignment pattern that is not a registered or resolved value.
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-policy-"));
  const historyFile = join(root, "history");
  const events: LandoEvent[] = [];
  const stdout: Chunk[] = [];
  try {
    // When
    await Effect.runPromise(
      runHostShellRepl({
        historyFile,
        resolveSecret: () => Effect.die("secret not expected"),
        io: {
          input: input({ _tag: "line", line: "printf 'API_TOKEN=plain\\n'" }, { _tag: "eof" }),
          writeStdout: (chunk) => stdout.push(chunk),
          writeStderr: () => {},
        },
      }).pipe(Effect.provide(eventLayer(events))),
    );

    // Then
    expect(decodeText(stdout)).toBe("API_TOKEN=plain\n");
    const post = events.find((event) => event._tag === "post-shell-exec");
    expect(post).toMatchObject({
      _tag: "post-shell-exec",
      stdout: "API_TOKEN=[redacted]\n",
      stderr: "",
    });
    const history = await readFile(historyFile, "utf8");
    expect(history).toContain("[redacted]");
    expect(history).not.toContain("plain");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolved secrets remain Bun Shell interpolations instead of executable syntax", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-secret-syntax-"));
  const marker = join(root, "injected");
  const stdout: Chunk[] = [];
  const secret = `safe; printf injected > '${marker}'`;

  try {
    // When
    const result = await Effect.runPromise(
      runHostShellRepl({
        cwd: root,
        resolveSecret: () => Effect.succeed(secret),
        io: {
          input: input({ _tag: "line", line: "printf '%s' ${secret:TOKEN}" }, { _tag: "eof" }),
          writeStdout: (chunk) => stdout.push(chunk),
          writeStderr: () => {},
        },
      }),
    );

    // Then
    expect(result.exitCode).toBe(0);
    expect(await Bun.file(marker).exists()).toBe(false);
    expect(decodeText(stdout).trim()).toBe("[redacted]");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("secret resolution preserves JavaScript replacement tokens literally", async () => {
  // Given
  const secret = "$&$`$'";
  const stdout: Chunk[] = [];

  // When
  const result = await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.succeed(secret),
      io: {
        input: input({ _tag: "line", line: "printf '%s' ${secret:TOKEN}" }, { _tag: "eof" }),
        writeStdout: (chunk) => stdout.push(chunk),
        writeStderr: () => {},
      },
    }),
  );

  // Then
  expect(result.exitCode).toBe(0);
  expect(decodeText(stdout).trim()).toBe("[redacted]");
});

test("resolved secrets split across output chunks are withheld until safely redacted", async () => {
  // Given
  const stdout: Chunk[] = [];

  // When
  await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.succeed("split-secret"),
      io: {
        input: input(
          {
            _tag: "line",
            line: "bun -e 'const s = process.argv[1]; process.stdout.write(s.slice(0, 6)); await Bun.sleep(20); process.stdout.write(s.slice(6))' ${secret:TOKEN}",
          },
          { _tag: "eof" },
        ),
        writeStdout: (chunk) => stdout.push(chunk),
        writeStderr: () => {},
      },
    }),
  );

  // Then
  expect(decodeText(stdout).trim()).toBe("[redacted]");
  expect(decodeText(stdout)).not.toContain("split-");
  expect(decodeText(stdout)).not.toContain("split-secret");
});

test("secret-shaped env values split across output chunks never reach IO", async () => {
  // Given
  const stdout: Chunk[] = [];

  // When
  await Effect.runPromise(
    runHostShellRepl({
      env: { API_TOKEN: "env-split-secret" },
      resolveSecret: () => Effect.die("secret not expected"),
      io: {
        input: input(
          {
            _tag: "line",
            line: "bun -e 'const s = process.env.API_TOKEN; process.stdout.write(s.slice(0, 4)); await Bun.sleep(20); process.stdout.write(s.slice(4))'",
          },
          { _tag: "eof" },
        ),
        writeStdout: (chunk) => stdout.push(chunk),
        writeStderr: () => {},
      },
    }),
  );

  // Then
  expect(decodeText(stdout).trim()).toBe("[redacted]");
  expect(decodeText(stdout)).not.toContain("env-");
  expect(decodeText(stdout)).not.toContain("env-split-secret");
});

test.each([
  { source: "host", service: true, output: "root" },
  { source: "host", service: false, output: "root" },
  { source: "session", service: true, output: "[redacted]" },
  { source: "session", service: false, output: "[redacted]" },
])(
  "DB_PASSWORD=root from the $source environment prints $output with service=$service",
  async ({ source, service, output }) => {
    // Given
    const previous = process.env.DB_PASSWORD;
    if (source === "host") process.env.DB_PASSWORD = "root";
    const stdout: Chunk[] = [];
    const events: LandoEvent[] = [];
    try {
      // When
      await Effect.runPromise(
        runHostShellRepl({
          ...(source === "session" ? { env: { DB_PASSWORD: "root" } } : {}),
          resolveSecret: () => Effect.die("secret not expected"),
          io: replIo([{ _tag: "line", line: "printf 'user root\\n'" }, { _tag: "eof" }], {
            stdout: (chunk) => stdout.push(chunk),
          }),
        }).pipe(
          Effect.provide(
            service
              ? Layer.merge(eventLayer(events), Layer.succeed(RedactionService, makeRedactionService()))
              : eventLayer(events),
          ),
        ),
      );
    } finally {
      if (previous === undefined) delete process.env.DB_PASSWORD;
      else process.env.DB_PASSWORD = previous;
    }
    // Then
    expect(decodeText(stdout)).toBe(`user ${output}\n`);
    expect(events.find((event) => event._tag === "post-shell-exec")).toMatchObject({
      stdout: `user ${output}\n`,
    });
  },
);

// The child waits for the test to see a specific prefix. Keep registered and
// resolved secrets, but don't let ambient tokens hold back the gate signal.
const gatedRedaction = (service = makeRedactionService()) =>
  Layer.succeed(
    RedactionService,
    RedactionService.of({
      ...service,
      payloadValues: (options) => service.payloadValues({ ...options, hostEnv: {} }),
    }),
  );

test("a resolved secret split from stdout into stderr is masked on the channel where it began", async () => {
  // Given: the child writes a marker and the secret's first half to stdout, then waits until
  // the REPL has delivered the marker before writing the second half to stderr.
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-cross-pipe-"));
  const gate = join(root, "gate");
  const stdout: Chunk[] = [];
  const stderr: Chunk[] = [];
  const events: LandoEvent[] = [];
  const controller = new AbortController();
  const script = `const s = process.argv[1]; process.stdout.write("M" + s.slice(0, 6)); while (!(await Bun.file(${JSON.stringify(gate)}).exists())) await Bun.sleep(5); process.stderr.write(s.slice(6) + "\\n")`;
  const running = Effect.runPromise(
    runHostShellRepl({
      signal: controller.signal,
      resolveSecret: () => Effect.succeed("split-secret"),
      io: {
        input: input({ _tag: "line", line: `bun -e '${script}' \${secret:TOKEN}` }, { _tag: "eof" }),
        writeStdout: (chunk) => {
          stdout.push(chunk);
          if (decodeText(stdout).startsWith("M")) void Bun.write(gate, "continue");
        },
        writeStderr: (chunk) => stderr.push(chunk),
      },
    }).pipe(Effect.provide(Layer.merge(eventLayer(events), gatedRedaction()))),
  );
  try {
    // When
    await Promise.race([
      running,
      Bun.sleep(10_000).then(() => Promise.reject(new Error("the line never finished"))),
    ]);

    // Then: the sentinel stays where the match began, and the newline returns to stderr.
    expect(decodeText(stdout)).toBe("M[redacted]");
    expect(decodeText(stderr)).toBe("\n");
    const post = events.find((event) => event._tag === "post-shell-exec");
    expect(post).toMatchObject({ _tag: "post-shell-exec", stdout: "M[redacted]", stderr: "\n" });
  } finally {
    controller.abort();
    await running.catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test("host shell output preserves invalid UTF-8 and ANSI escape bytes exactly", async () => {
  // Given: ANSI escapes and invalid UTF-8 followed by a newline.
  const expected = new Uint8Array([0x1b, 0x5b, 0x33, 0x31, 0x6d, 0xff, 0xfe, 0x80, 0x0a]);
  const stdout: Chunk[] = [];

  // When
  const result = await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.die("secret not expected"),
      io: {
        input: input(
          {
            _tag: "line",
            line: `bun -e 'process.stdout.write(Buffer.from(${JSON.stringify([...expected])}))'`,
          },
          { _tag: "eof" },
        ),
        writeStdout: (chunk) => stdout.push(chunk),
        writeStderr: () => {},
      },
    }),
  );

  // Then
  expect(result.exitCode).toBe(0);
  expect(concatBytes(stdout)).toEqual(expected);
});

test("newline-free output reaches IO before the command exits", async () => {
  // Given: the child writes a prompt-like line then waits for a gate file.
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-live-output-"));
  const gate = join(root, "gate");
  const stdout: Chunk[] = [];
  const delivered = Promise.withResolvers<string>();
  let seen = "";
  let completed = false;
  const controller = new AbortController();
  const script = `process.stdout.write("ready-now"); while (!(await Bun.file(${JSON.stringify(gate)}).exists())) await Bun.sleep(5);`;
  const running = Effect.runPromise(
    runHostShellRepl({
      signal: controller.signal,
      resolveSecret: () => Effect.die("secret not expected"),
      io: {
        input: input({ _tag: "line", line: `bun -e '${script}'` }, { _tag: "eof" }),
        writeStdout: (chunk) => {
          stdout.push(chunk);
          seen += decodeText([chunk]);
          if (seen.includes("ready-now")) delivered.resolve(seen);
        },
        writeStderr: () => {},
      },
    }).pipe(Effect.provide(gatedRedaction())),
  ).finally(() => {
    completed = true;
  });
  try {
    // When
    const first = await Promise.race([delivered.promise, Bun.sleep(2000).then(() => "timeout")]);

    // Then: output arrived while the command was still running.
    expect(first).toContain("ready-now");
    expect(completed).toBe(false);
    await Bun.write(gate, "continue");
    const result = await running;
    expect(result.exitCode).toBe(0);
    expect(decodeText(stdout)).toBe("ready-now\n");
  } finally {
    controller.abort();
    await running.catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("a possible registered-value suffix stays withheld until line end and flushes before the prompt", async () => {
  // Given: output ending in "top", a prefix of the registered "topsecret", then a gate.
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-flush-prompt-"));
  const gate = join(root, "gate");
  const stdout: Chunk[] = [];
  const delivered = Promise.withResolvers<string>();
  let seen = "";
  let promptSaw: string | undefined;
  let prompts = 0;
  const controller = new AbortController();
  const redaction = makeRedactionService();
  await Effect.runPromise(redaction.registerValues(["topsecret"]));
  const script = `process.stdout.write("safe-top"); while (!(await Bun.file(${JSON.stringify(gate)}).exists())) await Bun.sleep(5);`;
  const running = Effect.runPromise(
    runHostShellRepl({
      signal: controller.signal,
      resolveSecret: () => Effect.die("secret not expected"),
      io: {
        input: input({ _tag: "line", line: `bun -e '${script}'` }, { _tag: "eof" }),
        writeStdout: (chunk) => {
          stdout.push(chunk);
          seen += decodeText([chunk]);
          if (seen.includes("safe-")) delivered.resolve(seen);
        },
        writeStderr: () => {},
        prompt: () => {
          prompts += 1;
          promptSaw = decodeText(stdout);
        },
      },
    }).pipe(Effect.provide(gatedRedaction(redaction))),
  );
  try {
    // When
    const beforeExit = await Promise.race([delivered.promise, Bun.sleep(2000).then(() => "timeout")]);
    expect(beforeExit).toBe("safe-");
    expect(decodeText(stdout)).not.toContain("top");
    await Bun.write(gate, "continue");
    await running;

    // Then: the withheld tail is flushed with the line's final output before redrawing.
    expect(prompts).toBe(1);
    expect(promptSaw).toBe("safe-top\n");
    expect(decodeText(stdout)).toBe("safe-top\n");
  } finally {
    controller.abort();
    await running.catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "a terminal input failure while a line runs stops and joins that line before the REPL fails",
  async () => {
    // Given: the line records its pid and keeps running; the next input read then fails.
    const root = await mkdtemp(join(tmpdir(), "lando-host-repl-input-failure-"));
    const pidFile = join(root, "pid");
    const started = Promise.withResolvers<void>();
    const script = `await Bun.write(${JSON.stringify(pidFile)}, String(process.pid)); process.stdout.write("started\\n"); await Bun.sleep(30000);`;
    let reads = 0;
    const failingInput: AsyncIterable<ShellReplInput> = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          reads += 1;
          if (reads === 1) return { done: false, value: { _tag: "line", line: `bun -e '${script}'` } };
          await started.promise;
          throw new Error("terminal input failed");
        },
      }),
    };
    try {
      // When
      const exit = await Effect.runPromiseExit(
        runHostShellRepl({
          resolveSecret: () => Effect.die("secret not expected"),
          io: {
            input: failingInput,
            writeStdout: () => started.resolve(),
            writeStderr: () => {},
          },
        }).pipe(Effect.provide(gatedRedaction())),
      );
      const terminating = await killUnlessTerminating(Number(await readFile(pidFile, "utf8")));

      // Then: the session fails with the input error only after the line was stopped.
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) expect(String(Cause.squash(exit.cause))).toContain("terminal input failed");
      expect(terminating).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("an input iterator that throws synchronously fails the read the same way as one that rejects", async () => {
  const iterator: AsyncIterator<ShellReplInput> = {
    next: () => {
      throw new Error("terminal input failed");
    },
  };

  let read: Promise<ShellReplInput> | undefined;
  expect(() => {
    read = nextShellReplInput(iterator);
  }).not.toThrow();

  await expect(read).rejects.toThrow("terminal input failed");
});

test("post-shell-exec capture keeps a separate bounded prefix per field while terminal output is complete", async () => {
  // Given
  const events: LandoEvent[] = [];
  const stdout: Chunk[] = [];
  const stderr: Chunk[] = [];
  const size = 70_000;

  // When
  await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.die("secret not expected"),
      io: {
        input: input(
          {
            _tag: "line",
            line: `bun -e 'process.stdout.write("o".repeat(${size})); process.stderr.write("e".repeat(${size}))'`,
          },
          { _tag: "eof" },
        ),
        writeStdout: (chunk) => stdout.push(chunk),
        writeStderr: (chunk) => stderr.push(chunk),
      },
    }).pipe(Effect.provide(eventLayer(events))),
  );

  // Then
  const post = events.find((event) => event._tag === "post-shell-exec");
  expect(post).toMatchObject({
    _tag: "post-shell-exec",
    stdout: "o".repeat(65_536),
    stderr: "e".repeat(65_536),
  });
  expect(decodeText(stdout)).toBe(`${"o".repeat(size)}\n`);
  expect(decodeText(stderr)).toBe("e".repeat(size));
});

test("missing secret rejects only that line and the REPL continues without event leakage", async () => {
  const events: LandoEvent[] = [];
  const stdout: Chunk[] = [];
  const stderr: Chunk[] = [];
  const result = await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: (id) =>
        Effect.fail(new SecretNotFoundError({ message: "missing", secret: id, remediation: "set it" })),
      io: {
        input: input(
          { _tag: "line", line: "printf '${secret:MISSING}'" },
          { _tag: "line", line: "printf survived" },
          { _tag: "eof" },
        ),
        writeStdout: (chunk) => stdout.push(chunk),
        writeStderr: (chunk) => stderr.push(chunk),
      },
    }).pipe(Effect.provide(eventLayer(events))),
  );

  expect(result.exitCode).toBe(0);
  expect(decodeText(stdout)).toContain("survived");
  expect(decodeText(stderr)).toContain("missing");
  expect(events.map((event) => event._tag)).toEqual(["pre-shell-exec", "post-shell-exec"]);
  expect(JSON.stringify(events)).not.toContain("MISSING");
});

test("Ctrl+C interrupts only the active line with status 130 and accepts the next line", async () => {
  const events: LandoEvent[] = [];
  const stdout: Chunk[] = [];
  const delayedInput = (async function* (): AsyncIterable<ShellReplInput> {
    yield { _tag: "line", line: "sleep ${secret:WAIT}" };
    await Bun.sleep(50);
    yield { _tag: "interrupt" };
    yield { _tag: "line", line: "printf after-interrupt" };
    yield { _tag: "eof" };
  })();
  const result = await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.succeed("10"),
      io: {
        input: delayedInput,
        writeStdout: (chunk) => stdout.push(chunk),
        writeStderr: () => {},
      },
    }).pipe(Effect.provide(eventLayer(events))),
  );

  expect(result.exitCode).toBe(0);
  expect(decodeText(stdout)).toContain("after-interrupt");
  expect(events.filter((event) => event._tag === "post-shell-exec").map((event) => event.exitCode)).toEqual([
    130, 0,
  ]);
  expect(JSON.stringify(events)).not.toContain("${secret:WAIT}");
  expect(JSON.stringify(events)).toContain("[redacted]");
});

test("Ctrl+C that lands before the line starts is handled once", async () => {
  // The interrupt is already queued, so it wins the race before the evaluator spawns and the line rejects.
  const stdout: Chunk[] = [];
  let prompts = 0;
  const result = await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.die("secret not expected"),
      io: {
        input: input(
          { _tag: "line", line: "printf never" },
          { _tag: "interrupt" },
          { _tag: "line", line: "printf after-interrupt" },
          { _tag: "eof" },
        ),
        writeStdout: (chunk) => stdout.push(chunk),
        writeStderr: () => {},
        prompt: () => {
          prompts += 1;
        },
      },
    }),
  );

  expect(result.exitCode).toBe(0);
  expect(decodeText(stdout)).toBe("after-interrupt\n");
  // One prompt after the interrupted line and one after the next line: the interrupt is not replayed.
  expect(prompts).toBe(2);
});

test("exit uses last status, explicit exit overrides it, and terminal cleanup always runs", async () => {
  const closes: undefined[] = [];
  const result = await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.die("secret not expected"),
      io: {
        input: input({ _tag: "line", line: "exit 23" }),
        writeStdout: () => {},
        writeStderr: () => {},
        close: closes.push.bind(closes, undefined),
      },
    }),
  );

  expect(result.exitCode).toBe(23);
  expect(closes).toHaveLength(1);
});

test("explicit exit codes normalize to the portable 8-bit range", async () => {
  const result = await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.die("secret not expected"),
      io: replIo([{ _tag: "line", line: "exit 300" }]),
    }),
  );

  expect(result.exitCode).toBe(44);
});

test("negative explicit exit codes normalize to the portable 8-bit range", async () => {
  const result = await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.die("secret not expected"),
      io: replIo([{ _tag: "line", line: "exit -1" }]),
    }),
  );

  expect(result.exitCode).toBe(255);
});

test("exit does not prefetch another iterator item", async () => {
  // Given
  let reads = 0;
  const iterable: AsyncIterable<ShellReplInput> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        reads += 1;
        if (reads === 1) {
          return Promise.resolve({ done: false, value: { _tag: "line", line: "exit" } });
        }
        return Promise.reject(new Error("unexpected prefetched read"));
      },
    }),
  };

  // When
  const result = await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.die("secret not expected"),
      io: { input: iterable, writeStdout: () => {}, writeStderr: () => {} },
    }),
  );

  // Then
  expect(result.exitCode).toBe(0);
  expect(reads).toBe(1);
});

test("history read failure closes terminal IO exactly once", async () => {
  // Given
  const closes: undefined[] = [];

  // When
  const exit = await Effect.runPromiseExit(
    runHostShellRepl({
      historyFile: "history\0invalid",
      resolveSecret: () => Effect.die("secret not expected"),
      io: replIo([{ _tag: "eof" }], { close: closes.push.bind(closes, undefined) }),
    }),
  );

  // Then
  expect(exit._tag).toBe("Failure");
  expect(closes).toHaveLength(1);
});

test("directory preparation failure is redacted without a child status or history entry", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-launch-history-"));
  const historyFile = join(root, "history");
  const secret = "launch-failure-secret";
  const events: LandoEvent[] = [];
  await Bun.write(historyFile, "discarded-history\n");

  try {
    // When
    const exit = await Effect.runPromiseExit(
      runHostShellRepl({
        cwd: "cwd\0invalid",
        historyFile,
        historyLimit: 1,
        resolveSecret: () => Effect.succeed(secret),
        io: replIo([{ _tag: "line", line: "printf '${secret:TOKEN}'" }]),
      }).pipe(Effect.provide(eventLayer(events))),
    );

    // Then
    const history = await readFile(historyFile, "utf8");
    const retained = `${JSON.stringify({ events, exit })}\n${history}`;
    expect(events.map((event) => event._tag)).toEqual(["pre-shell-exec"]);
    expect(exit._tag).toBe("Failure");
    if (Exit.isFailure(exit)) {
      const error = Cause.findErrorOption(exit.cause);
      expect(error._tag).toBe("Some");
      if (error._tag === "Some") {
        expect(error.value).toMatchObject({ _tag: "ShellExecError", cwd: "cwd\0invalid" });
        expect(error.value.exitCode).toBeUndefined();
        expect(error.value.remediation).toMatch(/directory/i);
      }
    }
    expect(history.trim()).toBe("discarded-history");
    expect(retained).toContain("[redacted]");
    expect(retained).not.toContain(secret);
    expect(retained).not.toContain("${secret:TOKEN}");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Effect interruption aborts the active child and closes terminal IO", async () => {
  // Given
  const closes: undefined[] = [];

  // When
  await Effect.runPromise(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        runHostShellRepl({
          resolveSecret: () => Effect.die("secret not expected"),
          io: replIo([{ _tag: "line", line: "printf ready; sleep 5" }], {
            stdout: () => Effect.runSync(Deferred.succeed(ready, undefined)),
            close: closes.push.bind(closes, undefined),
          }),
        }),
      );
      yield* Deferred.await(ready);
      yield* Fiber.interrupt(fiber);
    }),
  );

  // Then
  expect(closes).toHaveLength(1);
});

test("spec abort stops the active child and closes terminal IO", async () => {
  // Given
  const controller = new AbortController();
  const closes: undefined[] = [];

  // When
  const result = await Effect.runPromise(
    runHostShellRepl({
      signal: controller.signal,
      resolveSecret: () => Effect.die("secret not expected"),
      io: replIo([{ _tag: "line", line: "printf ready; sleep 5" }], {
        stdout: () => controller.abort(),
        close: closes.push.bind(closes, undefined),
      }),
    }),
  );

  // Then
  expect(result.exitCode).toBe(130);
  expect(closes).toHaveLength(1);
});

test("session teardown never writes to IO after close", async () => {
  // Given
  const controller = new AbortController();
  let closed = false;
  const writes: string[] = [];
  const afterClose: string[] = [];

  // When
  const result = await Effect.runPromise(
    runHostShellRepl({
      signal: controller.signal,
      resolveSecret: () => Effect.die("secret not expected"),
      io: {
        input: input(
          {
            _tag: "line",
            line: "bun -e 'for (let i = 0; i < 4; i += 1) { process.stdout.write(\"chunk\" + i); await Bun.sleep(10); }'",
          },
          { _tag: "eof" },
        ),
        writeStdout: (chunk) => {
          if (closed) afterClose.push(`stdout:${decodeText([chunk])}`);
          else {
            writes.push("stdout");
            controller.abort();
          }
        },
        writeStderr: (chunk) => {
          if (closed) afterClose.push(`stderr:${decodeText([chunk])}`);
          else writes.push("stderr");
        },
        prompt: () => {
          if (closed) afterClose.push("prompt");
        },
        close: () => {
          closed = true;
        },
      },
    }),
  );

  // Then
  expect(result.exitCode).toBe(130);
  expect(closed).toBe(true);
  expect(writes).toEqual(["stdout"]);
  expect(afterClose).toEqual([]);
});

test("active abort does not await iterator return or leak a late pending-read rejection", async () => {
  // Given
  const controller = new AbortController();
  const unhandled: unknown[] = [];
  let reads = 0;
  let returns = 0;
  let rejectPending: ((reason?: unknown) => void) | undefined;
  const pendingRead = new Promise<IteratorResult<ShellReplInput>>((_resolve, reject) => {
    rejectPending = reject;
  });
  const iterable: AsyncIterable<ShellReplInput> = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        reads += 1;
        if (reads === 1) {
          return Promise.resolve({ done: false, value: { _tag: "line", line: "sleep 5" } });
        }
        controller.abort();
        return pendingRead;
      },
      return: () => {
        returns += 1;
        return new Promise<IteratorResult<ShellReplInput>>(() => {});
      },
    }),
  };
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  (process as NodeJS.EventEmitter).on("unhandledRejection", onUnhandled);

  try {
    // When
    const result = await Effect.runPromise(
      runHostShellRepl({
        signal: controller.signal,
        resolveSecret: () => Effect.die("secret not expected"),
        io: {
          input: iterable,
          writeStdout: () => {},
          writeStderr: () => {},
        },
      }),
    );
    rejectPending?.(new Error("late pending read failure"));
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Then
    expect(result.exitCode).toBe(130);
    expect(returns).toBe(1);
    expect(unhandled).toEqual([]);
  } finally {
    (process as NodeJS.EventEmitter).off("unhandledRejection", onUnhandled);
  }
}, 1_000);

test("spec abort while idle finalizes input and returns status 130", async () => {
  // Given
  const controller = new AbortController();
  const closes: undefined[] = [];
  const returns: undefined[] = [];
  const iterable: AsyncIterable<ShellReplInput> = {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<ShellReplInput>>(() => {}),
      return: () => {
        returns.push(undefined);
        return Promise.resolve({ done: true, value: undefined });
      },
    }),
  };

  // When
  const running = Effect.runPromise(
    runHostShellRepl({
      signal: controller.signal,
      resolveSecret: () => Effect.die("secret not expected"),
      io: {
        input: iterable,
        writeStdout: () => {},
        writeStderr: () => {},
        close: closes.push.bind(closes, undefined),
      },
    }),
  );
  controller.abort();
  const result = await running;

  // Then
  expect(result.exitCode).toBe(130);
  expect(closes).toHaveLength(1);
  expect(returns).toHaveLength(1);
});

test("the evaluator argv contains static code but never the command text", () => {
  expect(hostShellEvaluatorArgv().join(" ")).not.toContain("unique-secret-command-text");
  if (process.platform !== "win32") expect(hostShellEvaluatorArgv()).toContain("--no-orphans");
});

test.skipIf(process.platform !== "linux")("line abort leaves descendants terminating or gone", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-descendants-"));
  const pidFile = join(root, "pid");
  const controller = new AbortController();

  try {
    // When
    const result = await runHostShellLine({
      fragments: [`sh -c 'sleep 30 & echo $! > "${pidFile}"; echo ready; wait'`],
      values: [],
      cwd: root,
      signal: controller.signal,
      writeStdout: () => controller.abort(),
      writeStderr: () => {},
    });
    const pid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
    const terminating = await killUnlessTerminating(pid);

    // Then
    expect(result.exitCode).toBe(130);
    expect(terminating).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent sessions append bounded history without losing entries", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-concurrent-history-"));
  const historyFile = join(root, "history");

  try {
    // When
    await Promise.all(
      ["first", "second"].map((value) =>
        Effect.runPromise(
          runHostShellRepl({
            historyFile,
            historyLimit: 2,
            resolveSecret: () => Effect.die("secret not expected"),
            io: replIo([{ _tag: "line", line: `printf ${value}` }, { _tag: "eof" }]),
          }),
        ),
      ),
    );

    // Then
    expect((await readFile(historyFile, "utf8")).trim().split("\n").sort()).toEqual([
      "printf first",
      "printf second",
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("history limit zero persists and retains no entries", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-zero-history-"));
  const historyFile = join(root, "history");
  await Bun.write(historyFile, "old\n");

  try {
    // When
    await Effect.runPromise(
      runHostShellRepl({
        historyFile,
        historyLimit: 0,
        resolveSecret: () => Effect.die("secret not expected"),
        io: replIo([{ _tag: "line", line: "printf new" }, { _tag: "eof" }]),
      }),
    );

    // Then
    expect(await readFile(historyFile, "utf8")).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("history files retain private 0600 permissions", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-private-history-"));
  const historyFile = join(root, "history");

  try {
    // When
    await Effect.runPromise(
      runHostShellRepl({
        historyFile,
        resolveSecret: () => Effect.die("secret not expected"),
        io: replIo([{ _tag: "line", line: "printf private" }, { _tag: "eof" }]),
      }),
    );

    // Then
    expect((await stat(historyFile)).mode & 0o777).toBe(0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("history persists when the per-app parent directory does not exist yet", async () => {
  // Given — mirrors real makeLandoPaths().shellHistoryFile layout for a new app.
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-nested-history-"));
  const historyFile = makeLandoPaths({ userDataRoot: join(root, "data") }).shellHistoryFile("app", root);

  try {
    // When
    await Effect.runPromise(
      runHostShellRepl({
        historyFile,
        resolveSecret: () => Effect.die("secret not expected"),
        io: replIo([{ _tag: "line", line: "printf nested-ok" }, { _tag: "eof" }]),
      }),
    );

    // Then
    expect(await readFile(historyFile, "utf8")).toBe("printf nested-ok\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an already-aborted line is never sent to the evaluator", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-aborted-"));
  const marker = join(root, "sent");
  const controller = new AbortController();
  controller.abort();
  try {
    const result = await runHostShellLine({
      fragments: [`printf sent > '${marker}'`],
      values: [],
      cwd: root,
      signal: controller.signal,
      writeStdout: () => {},
      writeStderr: () => {},
    });

    expect(result.exitCode).toBe(130);
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("interactive host lines see LANDO_HOST_EVENT from the step env", async () => {
  const stdout: Chunk[] = [];
  const result = await runHostShellLine({
    fragments: ['printf "%s" "$LANDO_HOST_EVENT"'],
    values: [],
    env: { LANDO_HOST_EVENT: "1" },
    writeStdout: (chunk) => stdout.push(chunk),
    writeStderr: () => {},
  });

  expect(result.exitCode).toBe(0);
  expect(decodeText(stdout)).toBe("1");
});

test("the evaluator bootstrap marker is absent from the user command environment", async () => {
  // Given
  const stdout: Chunk[] = [];
  // When
  const result = await runHostShellLine({
    fragments: ['printf "%s%s" "$BUN_BE_BUN" "$BUN_FEATURE_FLAG_NO_ORPHANS"'],
    values: [],
    writeStdout: (chunk) => stdout.push(chunk),
    writeStderr: () => {},
  });

  // Then
  expect(result.exitCode).toBe(0);
  expect(decodeText(stdout)).toBe("");
});

test("dialect rejection leaves lastStatus 2 when the session ends on a bad line", async () => {
  const stderr: Chunk[] = [];
  const result = await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.die("secret not expected"),
      io: {
        input: input({ _tag: "line", line: "echo $?" }, { _tag: "eof" }),
        writeStdout: () => {},
        writeStderr: (chunk) => stderr.push(chunk),
      },
    }),
  );
  expect(result.exitCode).toBe(2);
  expect(decodeText(stderr)).toContain("Bun Shell does not expand $?");
});

test("rejects Bun Shell dialect gaps, sets status 2, and re-prompts without eval or history", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-host-repl-dialect-"));
  const historyFile = join(root, "history");
  const events: LandoEvent[] = [];
  const stderr: Chunk[] = [];
  const stdout: Chunk[] = [];
  let prompts = 0;
  try {
    // When: a bad line is followed by a good line and eof
    const result = await Effect.runPromise(
      runHostShellRepl({
        historyFile,
        resolveSecret: () => Effect.die("secret not expected"),
        io: {
          input: input(
            { _tag: "line", line: "echo $?" },
            { _tag: "line", line: "printf ok" },
            { _tag: "eof" },
          ),
          writeStdout: (chunk) => stdout.push(chunk),
          writeStderr: (chunk) => stderr.push(chunk),
          prompt: () => {
            prompts += 1;
          },
        },
      }).pipe(Effect.provide(eventLayer(events))),
    );

    // Then
    expect(result.exitCode).toBe(0); // last good line succeeded; eof returns lastStatus from printf
    expect(decodeText(stderr)).toContain("Bun Shell does not expand $?");
    expect(decodeText(stderr)).toMatch(/Branch on the exit status|&&|\|\|/u);
    expect(decodeText(stdout)).toContain("ok");
    expect(prompts).toBeGreaterThanOrEqual(1);
    expect(events.filter((event) => event._tag === "pre-shell-exec")).toHaveLength(1);
    expect(events.some((event) => "command" in event && String(event.command).includes("$?"))).toBe(false);
    const history = await readFile(historyFile, "utf8").catch(() => "");
    expect(history).not.toContain("$?");
    expect(history).toContain("printf ok");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dialect rejection never evaluates secret values in the scan text", async () => {
  // Given a secret that itself contains braced syntax; scan must not see the secret body
  const stderr: Chunk[] = [];
  const stdout: Chunk[] = [];
  const secret = "${SHOULD_NOT_SCAN}";
  // When
  const result = await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.succeed(secret),
      io: {
        input: input({ _tag: "line", line: "printf '%s' ${secret:TOKEN}" }, { _tag: "eof" }),
        writeStdout: (chunk) => stdout.push(chunk),
        writeStderr: (chunk) => stderr.push(chunk),
      },
    }),
  );
  // Then: secret-only line is dialect-clean after secret refs are stripped
  expect(result.exitCode).toBe(0);
  expect(decodeText(stderr)).not.toContain("SHOULD_NOT_SCAN");
  expect(decodeText(stdout)).toContain("[redacted]");
});

test("dialect columns count a secret reference at its typed length", async () => {
  // Given a line whose redirection follows a secret reference
  const stderr: Chunk[] = [];
  // When
  const result = await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.succeed("value"),
      io: {
        input: input({ _tag: "line", line: "echo ${secret:FOO} >&2" }, { _tag: "eof" }),
        writeStdout: () => undefined,
        writeStderr: (chunk) => stderr.push(chunk),
      },
    }),
  );
  // Then the column points at >&2 in the line as typed
  expect(result.exitCode).toBe(2);
  expect(decodeText(stderr)).toContain("Column 20: Bun Shell needs an explicit source descriptor in >&2.");
});

test("pre-fills the corrected line, secret references intact, and runs it only when submitted", async () => {
  // Given a rejected line with a mechanical fix, then the user pressing Enter on the pre-fill
  const stderr: Chunk[] = [];
  const stdout: Chunk[] = [];
  const prompts: Array<string | undefined> = [];
  const lines: ShellReplInput[] = [
    { _tag: "line", line: "echo ${secret:FOO} ${HOME} >&2" },
    { _tag: "line", line: "echo ${secret:FOO} $HOME 1>&2" },
    { _tag: "eof" },
  ];
  // When
  const result = await Effect.runPromise(
    runHostShellRepl({
      env: { HOME: "/home/someone" },
      resolveSecret: () => Effect.succeed("value"),
      io: {
        input: input(...lines),
        writeStdout: (chunk) => stdout.push(chunk),
        writeStderr: (chunk) => stderr.push(chunk),
        prompt: (initial) => prompts.push(initial),
      },
    }),
  );
  // Then the first prompt after the rejection carries the fix and the submitted fix runs
  expect(prompts[0]).toBe("echo ${secret:FOO} $HOME 1>&2");
  expect(decodeText(stderr)).toContain("Press Enter to run the corrected line, or edit it.");
  expect(decodeText(stderr)).toContain("/home/someone");
  expect(result.exitCode).toBe(0);
});

test("offers no pre-fill when a finding needs a decision", async () => {
  // Given
  const prompts: Array<string | undefined> = [];
  const stderr: Chunk[] = [];
  // When
  await Effect.runPromise(
    runHostShellRepl({
      resolveSecret: () => Effect.die("secret not expected"),
      io: {
        input: input({ _tag: "line", line: "false; echo $? >&2" }, { _tag: "eof" }),
        writeStdout: () => undefined,
        writeStderr: (chunk) => stderr.push(chunk),
        prompt: (initial) => prompts.push(initial),
      },
    }),
  );
  // Then both findings print and the prompt comes back empty
  expect(prompts).toEqual([undefined]);
  expect(decodeText(stderr)).toContain("Bun Shell does not expand $?.");
  expect(decodeText(stderr)).toContain("Bun Shell needs an explicit source descriptor in >&2.");
  expect(decodeText(stderr)).not.toContain("Press Enter");
});
