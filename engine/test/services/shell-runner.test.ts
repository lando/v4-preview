import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ShellExecError } from "@lando/sdk/errors";
import type { LandoEvent, ShellCommandOptions, ShellReplInput } from "@lando/sdk/services";
import { EventService, ShellRunner } from "@lando/sdk/services";
import { Cause, type Context, Effect, Exit, Layer, Queue, Stream } from "effect";
import { withShellRedactionTokens } from "../../src/services/shell-runner";
import { testRedactionLayer } from "../redaction.ts";
import * as BunShellRunner from "../shell-runner.ts";

const redactionLayer = testRedactionLayer(["topsecret"]);

const unexpectedReplIO = () => {
  throw new TypeError("Interactive shell IO was not expected in this test.");
};
const shellRunnerLayer = BunShellRunner.layer(unexpectedReplIO);

const captureEventsLayer = (events: LandoEvent[]) =>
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
    } satisfies Context.Service.Shape<typeof EventService>),
  );

const execShell = (command: string, options?: ShellCommandOptions) =>
  Effect.runPromise(
    Effect.flatMap(ShellRunner, (shellRunner) => shellRunner.exec(command, options)).pipe(
      Effect.provide(shellRunnerLayer),
    ),
  );

const replInput = (...events: ReadonlyArray<ShellReplInput>): AsyncIterable<ShellReplInput> =>
  (async function* () {
    yield* events;
  })();

describe("BunShellRunner.layer", () => {
  test.each(["exec", "run"] as const)("%s derives PWD from supplied cwd", async (method) => {
    // Given
    const cwd = await mkdtemp(join(tmpdir(), "lando-shell-pwd-"));
    try {
      // When
      const result = await Effect.runPromise(
        Effect.flatMap(ShellRunner, (shell) => shell[method]('pwd; printf "%s\\n" "$PWD"', { cwd })).pipe(
          Effect.provide(shellRunnerLayer),
        ),
      );
      // Then
      const canonical = await realpath(cwd);
      expect(result).toEqual({ exitCode: 0, stdout: `${canonical}\n${canonical}\n`, stderr: "" });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test.each([undefined, "caller-pwd", ""])("interactive honors cwd and PWD override %j", async (pwd) => {
    // Given
    const cwd = await mkdtemp(join(tmpdir(), "lando-shell-interactive-pwd-"));
    let stdout = "";
    try {
      // When
      const result = await Effect.runPromise(
        Effect.flatMap(ShellRunner, (shell) =>
          shell.interactive({
            cwd,
            ...(pwd === undefined ? {} : { env: { PWD: pwd } }),
            resolveSecret: () => Effect.die("secret not expected"),
            io: {
              input: replInput({ _tag: "line", line: 'pwd; printf "%s\\n" "$PWD"' }, { _tag: "eof" }),
              writeStdout: (chunk) => {
                stdout += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
              },
              writeStderr: () => {},
            },
          }),
        ).pipe(Effect.provide(shellRunnerLayer)),
      );
      // Then
      expect(result.exitCode).toBe(0);
      const canonical = await realpath(cwd);
      expect(stdout).toBe(`${canonical}\n${pwd ?? canonical}\n`);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("runs a command with env and captures stdout", async () => {
    const result = await execShell("echo $FOO", { env: { FOO: "bar" } });

    expect(result).toEqual({ exitCode: 0, stdout: "bar\n", stderr: "" });
  });

  test("runs shell metacharacters through Bun shell", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "lando-shell-runner-"));
    try {
      const result = await execShell("printf 'hi' | tr a-z A-Z && printf '!' > output.txt", { cwd });

      expect(result).toEqual({ exitCode: 0, stdout: "HI", stderr: "" });
      expect(await Bun.file(join(cwd, "output.txt")).text()).toBe("!");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("forwards argv structurally without evaluating shell metacharacters", async () => {
    // Given
    const cwd = await mkdtemp(join(tmpdir(), "lando-shell-runner-argv-"));
    const argv = ["two words", "", "$(touch unwanted)", "it's-safe"];

    try {
      // When
      const result = await execShell("printf '<%s>\\n'", { cwd, argv });

      // Then
      expect(result).toEqual({
        exitCode: 0,
        stdout: "<two words>\n<>\n<$(touch unwanted)>\n<it's-safe>\n",
        stderr: "",
      });
      expect(await Bun.file(join(cwd, "unwanted")).exists()).toBe(false);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("fails with ShellExecError for invalid shell syntax", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.flatMap(ShellRunner, (shellRunner) => shellRunner.exec("echo &&")).pipe(
        Effect.provide(shellRunnerLayer),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(ShellExecError);
        if (!(failure.value instanceof ShellExecError)) throw failure.value;
        expect(failure.value.command).toBe("echo &&");
      }
    }
  });

  test("refuses text Bun Shell would misread before anything starts", async () => {
    // Given a command whose first part would run before Bun Shell reached the bad redirection
    const root = await mkdtemp(join(tmpdir(), "lando-shell-dialect-"));
    const events: LandoEvent[] = [];
    try {
      // When
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(ShellRunner, (shell) => shell.exec("touch ran; echo done >&2", { cwd: root })).pipe(
          Effect.provide(Layer.mergeAll(shellRunnerLayer, redactionLayer, captureEventsLayer(events))),
        ),
      );
      // Then nothing ran, no exec event was published, and the error carries the fix
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value.message).toBe(
            "Column 22: Bun Shell needs an explicit source descriptor in >&2.",
          );
          expect(failure.value.remediation).toBe("Write 1>&2.");
          if (!(failure.value instanceof ShellExecError)) throw failure.value;
          expect(failure.value.exitCode).toBeUndefined();
        }
      }
      expect(await Bun.file(join(root, "ran")).exists()).toBe(false);
      expect(events.filter((event) => event._tag === "pre-shell-exec")).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("runScript scans .sh files with script positionals and leaves other files to Bun", async () => {
    // Given a Bun Shell script, a script that uses $#, and a TypeScript file with a ${...} template
    const root = await mkdtemp(join(tmpdir(), "lando-shell-script-dialect-"));
    try {
      await writeFile(join(root, "ok.sh"), 'echo "first=$1"\n');
      await writeFile(join(root, "bad.sh"), "touch ran\necho $#\n");
      await writeFile(join(root, "template.ts"), "const name = 'x'; console.log(`hi ${name}`);\n");
      const run = (file: string, argv: string[] = []) =>
        Effect.runPromiseExit(
          Effect.flatMap(ShellRunner, (shell) =>
            shell.runScript(file, { cwd: root, argv, capture: true }),
          ).pipe(Effect.provide(shellRunnerLayer)),
        );
      // When
      const ok = await run(join(root, "ok.sh"), ["one"]);
      const bad = await run("bad.sh");
      const template = await run(join(root, "template.ts"));
      // Then
      expect(Exit.isSuccess(ok) && ok.value.stdout).toBe("first=one\n");
      expect(Exit.isFailure(bad)).toBe(true);
      if (Exit.isFailure(bad)) {
        const failure = Cause.findErrorOption(bad.cause);
        if (failure._tag === "Some")
          expect(failure.value.message).toBe(`${join(root, "bad.sh")}:2:6: Bun Shell does not expand $#.`);
      }
      expect(await Bun.file(join(root, "ran")).exists()).toBe(false);
      expect(Exit.isSuccess(template) && template.value.stdout).toBe("hi x\n");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("fails with ShellExecError for non-zero exits", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.flatMap(ShellRunner, (shellRunner) => shellRunner.exec("printf 'nope' && exit 7")).pipe(
        Effect.provide(shellRunnerLayer),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value).toBeInstanceOf(ShellExecError);
        if (!(failure.value instanceof ShellExecError)) throw failure.value;
        expect(failure.value.exitCode).toBe(7);
        expect(failure.value.stdout).toBe("nope");
      }
    }
  });

  test("redacts constructed ShellExecError fields when RedactionService is present", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "lando-shell-topsecret-"));
    try {
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(ShellRunner, (shellRunner) =>
          shellRunner.exec("echo topsecret && echo topsecret 1>&2 && exit 7", {
            cwd,
            env: { BUN_AUTH_TOKEN: "topsecret" },
          }),
        ).pipe(Effect.provide(Layer.mergeAll(shellRunnerLayer, redactionLayer))),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value).toBeInstanceOf(ShellExecError);
          if (!(failure.value instanceof ShellExecError)) throw failure.value;
          expect(failure.value.message).not.toContain("topsecret");
          expect(failure.value.command).not.toContain("topsecret");
          expect(failure.value.cwd).not.toContain("topsecret");
          expect(failure.value.stdout).not.toContain("topsecret");
          expect(failure.value.stdout).toContain("[redacted]");
          expect(failure.value.stderr ?? "").not.toContain("topsecret");
          expect(failure.value.command).toContain("[redacted]");
          expect(failure.value.cwd).toContain("[redacted]");
        }
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("redacts successful pre/post shell event payloads when RedactionService is present", async () => {
    const events: LandoEvent[] = [];
    const result = await Effect.runPromise(
      Effect.flatMap(ShellRunner, (shellRunner) =>
        shellRunner.exec("echo topsecret", { env: { BUN_AUTH_TOKEN: "topsecret" } }),
      ).pipe(Effect.provide(Layer.mergeAll(shellRunnerLayer, redactionLayer, captureEventsLayer(events)))),
    );

    expect(result.stdout).toContain("topsecret");
    expect(events.map((event) => event._tag)).toEqual(["pre-shell-exec", "post-shell-exec"]);
    const payload = JSON.stringify(events);
    expect(payload).not.toContain("topsecret");
    expect(payload).toContain("[redacted]");
  });

  test("redacts scoped tokens from shell events without exporting them to the child", async () => {
    // Given
    const events: LandoEvent[] = [];
    const secret = "event-task-secret";

    // When
    const result = await Effect.runPromise(
      withShellRedactionTokens(
        { substring: [secret] },
        Effect.flatMap(ShellRunner, (shellRunner) =>
          shellRunner.exec(`test -z "$EVENT_TASK_TOKEN" && printf '${secret}' && printf '${secret}' 1>&2`),
        ),
      ).pipe(Effect.provide(Layer.mergeAll(shellRunnerLayer, redactionLayer, captureEventsLayer(events)))),
    );

    // Then
    expect(result).toEqual({ exitCode: 0, stdout: secret, stderr: secret });
    expect(events.map((event) => event._tag)).toEqual(["pre-shell-exec", "post-shell-exec"]);
    const payload = JSON.stringify(events);
    expect(payload).not.toContain(secret);
    expect(payload).toContain("[redacted]");
  });

  test("does not publish shell exec events without RedactionService", async () => {
    const events: LandoEvent[] = [];
    const result = await Effect.runPromise(
      Effect.flatMap(ShellRunner, (shellRunner) =>
        shellRunner.exec("echo topsecret", { env: { BUN_AUTH_TOKEN: "topsecret" } }),
      ).pipe(Effect.provide(Layer.mergeAll(shellRunnerLayer, captureEventsLayer(events)))),
    );

    expect(result.stdout).toContain("topsecret");
    expect(events).toEqual([]);
  });

  test("interactive executes Bun Shell lines, continues after nonzero, and exits with last status", async () => {
    let stdout = "";
    const result = await Effect.runPromise(
      Effect.flatMap(ShellRunner, (shellRunner) =>
        shellRunner.interactive({
          resolveSecret: () => Effect.die("secret not expected"),
          io: {
            input: replInput(
              { _tag: "line", line: "printf 'hi' | tr a-z A-Z" },
              { _tag: "line", line: "bun -e 'process.exit(7)'" },
              { _tag: "line", line: "printf next" },
              { _tag: "eof" },
            ),
            writeStdout: (chunk) => {
              stdout += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
            },
            writeStderr: () => {},
          },
        }),
      ).pipe(Effect.provide(shellRunnerLayer)),
    );

    expect(result).toEqual({ exitCode: 0 });
    expect(stdout).toContain("HI");
    expect(stdout).toContain("next");
  });

  test("interactive resolves secrets and persists only bounded redacted history", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-shell-history-"));
    const historyFile = join(root, "nested", "history");
    try {
      await mkdir(join(root, "nested"));
      await writeFile(historyFile, "old-1\nold-2\n");
      const events: LandoEvent[] = [];
      let stdout = "";
      const result = await Effect.runPromise(
        Effect.flatMap(ShellRunner, (shellRunner) =>
          shellRunner.interactive({
            resolveSecret: (id) => Effect.succeed(id === "TOKEN" ? "topsecret" : ""),
            historyFile,
            historyLimit: 2,
            io: {
              input: replInput(
                { _tag: "line", line: "printf '${secret:TOKEN}'" },
                { _tag: "line", line: "printf done" },
                { _tag: "eof" },
              ),
              writeStdout: (chunk) => {
                stdout += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
              },
              writeStderr: () => {},
            },
          }),
        ).pipe(Effect.provide(Layer.mergeAll(shellRunnerLayer, redactionLayer, captureEventsLayer(events)))),
      );

      expect(result.exitCode).toBe(0);
      expect(stdout).toContain("[redacted]");
      expect(stdout).not.toContain("topsecret");
      expect(await readFile(historyFile, "utf8")).toBe("printf '[redacted]'\nprintf done\n");
      expect(events.map((event) => event._tag)).toEqual([
        "pre-shell-exec",
        "post-shell-exec",
        "pre-shell-exec",
        "post-shell-exec",
      ]);
      expect(JSON.stringify(events)).not.toContain("topsecret");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("interactive honors --no-history without touching history IO", async () => {
    const result = await Effect.runPromise(
      Effect.flatMap(ShellRunner, (shellRunner) =>
        shellRunner.interactive({
          resolveSecret: () => Effect.die("secret not expected"),
          io: {
            input: replInput({ _tag: "line", line: "printf ok" }, { _tag: "eof" }),
            writeStdout: () => {},
            writeStderr: () => {},
          },
        }),
      ).pipe(Effect.provide(shellRunnerLayer)),
    );

    expect(result.exitCode).toBe(0);
  });

  test("interactive uses injected IO when the caller does not supply IO", async () => {
    // Given
    let factoryCalls = 0;
    const injected = BunShellRunner.layer(() => {
      factoryCalls += 1;
      return {
        input: replInput({ _tag: "eof" }),
        writeStdout: () => {},
        writeStderr: () => {},
      };
    });

    // When
    const result = await Effect.runPromise(
      Effect.flatMap(ShellRunner, (shellRunner) =>
        shellRunner.interactive({ resolveSecret: () => Effect.die("secret not expected") }),
      ).pipe(Effect.provide(injected)),
    );

    // Then
    expect(result).toEqual({ exitCode: 0 });
    expect(factoryCalls).toBe(1);
  });

  test("interactive caller IO overrides the injected factory", async () => {
    // Given
    let factoryCalls = 0;
    const injected = BunShellRunner.layer(() => {
      factoryCalls += 1;
      return { input: replInput({ _tag: "eof" }), writeStdout: () => {}, writeStderr: () => {} };
    });

    // When
    const result = await Effect.runPromise(
      Effect.flatMap(ShellRunner, (shellRunner) =>
        shellRunner.interactive({
          resolveSecret: () => Effect.die("secret not expected"),
          io: {
            input: replInput({ _tag: "line", line: "exit 7" }),
            writeStdout: () => {},
            writeStderr: () => {},
          },
        }),
      ).pipe(Effect.provide(injected)),
    );

    // Then
    expect(result).toEqual({ exitCode: 7 });
    expect(factoryCalls).toBe(0);
  });
});
