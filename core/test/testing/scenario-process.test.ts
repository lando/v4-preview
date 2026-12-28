import { expect, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { scenarioChild, startScenarioProcess } from "../../src/testing/scenario-process";

const startChild = (script: string) =>
  startScenarioProcess(
    scenarioChild([process.execPath, "-e", script], {
      cwd: process.cwd(),
      env: process.env,
      mode: "host-only",
    }),
    { command: ["test-child"], stdin: "pipe" },
  );

test("reports captured, redacted output when a line wait times out with the child still running", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* startChild(`
          console.error("waiting on stdin");
          process.stderr.write('password="stdoutline-canary\\ncontinued-secret');
          console.log("ready");
          console.log("x".repeat(8 * 1024) + "past-excerpt");
          console.log("waiting");
          await Bun.stdin.text();
        `);
        yield* child.stdoutLine((line) => line === "waiting");
        const failure = yield* Effect.flip(child.stdoutLine((line) => line === "done", { timeoutMs: 200 }));
        expect(failure.reason).toBe("line-timeout");
        expect(failure.timeout?.running).toBe(true);
        expect(failure.timeout?.elapsedMs).toBeGreaterThan(0);
        const stdout = failure.timeout?.stdout;
        expect(stdout).toContain("ready");
        expect(stdout).not.toContain("past-excerpt");
        for (const diagnostic of [failure.stderr, failure.message]) {
          expect(diagnostic).toContain("waiting on stdin");
          expect(diagnostic).not.toContain("stdoutline-canary");
          expect(diagnostic).not.toContain("continued-secret");
        }
      }),
    ),
  );
});

test("reports captured output when waiting for exit times out", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* startChild('console.log("ready"); await Bun.stdin.text();');
        yield* child.stdoutLine((line) => line === "ready");
        const exit = yield* Effect.flip(child.result).pipe(Effect.forkChild);
        yield* TestClock.adjust("20 seconds");
        expect(yield* Fiber.join(exit)).toMatchObject({
          reason: "exit-timeout",
          timeout: { running: true, stdout: "ready\n" },
        });
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );
});

test("allows a cold first matching line past 20 seconds but keeps the later line deadline", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const child = yield* startChild(`
          console.log("starting");
          for await (const chunk of Bun.stdin.stream()) process.stdout.write(chunk);
        `);
        const first = yield* child.stdoutLine((line) => line === "ready").pipe(Effect.forkChild);
        yield* TestClock.adjust("21 seconds");
        yield* child.write("ready\n");
        expect(yield* Fiber.join(first)).toBe("ready");

        const later = yield* Effect.flip(child.stdoutLine((line) => line === "done")).pipe(Effect.forkChild);
        yield* TestClock.adjust("20 seconds");
        expect((yield* Fiber.join(later)).reason).toBe("line-timeout");
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );
});

test("host-only scenario children preserve Windows ACL launcher env vars and drop unrelated vars", () => {
  const child = scenarioChild(["lando", "mcp"], {
    cwd: process.cwd(),
    env: {
      Path: "C:\\Windows\\System32",
      SYSTEMROOT: "C:\\Windows",
      SystemRoot: "C:\\Windows",
      ProgramFiles: "C:\\Program Files",
      PROGRAMFILES: "C:\\Program Files",
      ProgramData: "C:\\ProgramData",
      ALLUSERSPROFILE: "C:\\ProgramData",
      CommonProgramFiles: "C:\\Program Files\\Common Files",
      USERPROFILE: "C:\\Users\\runneradmin",
      USERNAME: "runneradmin",
      COMPUTERNAME: "WIN-RUNNER",
      OS: "Windows_NT",
      UNRELATED_SECRET: "should-not-pass",
    },
    mode: "host-only",
  });
  expect(child.env).toMatchObject({
    Path: "C:\\Windows\\System32",
    SYSTEMROOT: "C:\\Windows",
    SystemRoot: "C:\\Windows",
    ProgramFiles: "C:\\Program Files",
    PROGRAMFILES: "C:\\Program Files",
    ProgramData: "C:\\ProgramData",
    ALLUSERSPROFILE: "C:\\ProgramData",
    CommonProgramFiles: "C:\\Program Files\\Common Files",
    USERPROFILE: "C:\\Users\\runneradmin",
    USERNAME: "runneradmin",
    COMPUTERNAME: "WIN-RUNNER",
    OS: "Windows_NT",
  });
  expect("UNRELATED_SECRET" in child.env).toBe(false);
});

test("explicit env overrides reach a host-only scenario child, but the spawn guards still win", () => {
  const child = scenarioChild(["lando", "app:config:set"], {
    cwd: process.cwd(),
    env: { LANDO_VALUE_FILE_DEBUG: "from-parent" },
    envOverrides: {
      LANDO_VALUE_FILE_DEBUG: "1",
      PWD: "/elsewhere",
      BUN_BE_BUN: "1",
    },
    mode: "host-only",
  });
  expect(child.env.LANDO_VALUE_FILE_DEBUG).toBe("1");
  expect(child.env.PWD).toBe(process.cwd());
  expect(child.env.BUN_BE_BUN).toBeUndefined();
});
