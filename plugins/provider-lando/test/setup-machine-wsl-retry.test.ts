import { expect, test } from "bun:test";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Clock, Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import { type MachineSpawn, makeSystemPodmanMachineRunner } from "../src/setup.ts";

const CREATED = "2026-12-24T00:00:00Z";
const INSPECTED = {
  exitCode: 0,
  stdout: JSON.stringify([{ State: "running", Created: CREATED }]),
  stderr: "",
};
/** What `podman machine inspect` returned on a real Windows host when WSL dropped its call. */
const DROPPED = {
  exitCode: 125,
  stdout: "",
  stderr:
    "Error: command C:\\WINDOWS\\system32\\wsl.exe [-u root -d podman-lando sh] failed: exit status 0xffffffff ()\n",
};
/** The same drop seen by a direct `wsl.exe` call, whose own messages are UTF-16. */
const DROPPED_DIRECT = {
  exitCode: 255,
  stdout: [..."A connection attempt failed.\r\nError code: Wsl/Service/0x8007274c\r\n"].join("\0"),
  stderr: "",
};
const REFUSED = { exitCode: 125, stdout: "", stderr: "Error: permission denied\n" };

const scripted = (script: ReadonlyArray<typeof INSPECTED>) => {
  const calls: string[][] = [];
  const spawn: MachineSpawn = (argv) => {
    const next = script[Math.min(calls.length, script.length - 1)] ?? INSPECTED;
    calls.push([...argv]);
    return {
      stdout: new Blob([next.stdout]).stream(),
      stderr: new Blob([next.stderr]).stream(),
      exited: Promise.resolve(next.exitCode),
    };
  };
  const runner = makeSystemPodmanMachineRunner("podman", "lando", "win32", spawn, {});
  return { runner, calls };
};

/** Skips the delays between attempts. */
const run = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Effect.result(effect));
      while (fiber.pollUnsafe() === undefined) {
        yield* Effect.promise(() => Bun.sleep(1));
        yield* TestClock.adjust("1 second");
      }
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );

test("a machine query runs again when WSL drops the call", async () => {
  const { runner, calls } = scripted([DROPPED, DROPPED, INSPECTED]);
  expect(await run(runner.inspect)).toEqual(Result.succeed("running"));
  expect(calls).toHaveLength(3);
});

test("a dropped direct guest query runs again", async () => {
  const { runner, calls } = scripted([DROPPED_DIRECT, INSPECTED]);
  expect(Result.isSuccess(await run(runner.verifyNativeInit ?? Effect.die("missing")))).toBe(true);
  expect(calls.map(([command]) => command)).toEqual(["wsl.exe", "wsl.exe"]);
});

/** Runs `inspect` once per entry of `queries`, each call taking the scripted time on the test clock. */
const timed = (
  script: ReadonlyArray<{ readonly seconds: number; readonly answer: typeof INSPECTED }>,
  queries: number,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const context = yield* Effect.context<never>();
      let calls = 0;
      const runner = makeSystemPodmanMachineRunner(
        "podman",
        "lando",
        "win32",
        () => {
          const next = script[Math.min(calls, script.length - 1)] ?? { seconds: 0, answer: INSPECTED };
          calls += 1;
          return {
            stdout: new Blob([next.answer.stdout]).stream(),
            stderr: new Blob([next.answer.stderr]).stream(),
            exited: Effect.runPromise(
              Effect.sleep(`${next.seconds} seconds`).pipe(
                Effect.as(next.answer.exitCode),
                Effect.provideContext(context),
              ),
            ),
          };
        },
        {},
      );
      const outcomes = [];
      for (let query = 0; query < queries; query += 1) {
        const before = { calls, at: yield* Clock.currentTimeMillis };
        const fiber = yield* Effect.forkChild(Effect.result(runner.inspect));
        while (fiber.pollUnsafe() === undefined) {
          yield* Effect.promise(() => Bun.sleep(1));
          yield* TestClock.adjust("250 millis");
        }
        const result = yield* Fiber.join(fiber);
        const elapsed = (yield* Clock.currentTimeMillis) - before.at;
        outcomes.push({ result, elapsed, calls: calls - before.calls });
      }
      return outcomes;
    }).pipe(Effect.provide(TestClock.layer())),
  );

test("a healthy query still runs after earlier drops used up the wait", async () => {
  // Given three queries that recovered from a drop, and a fourth drop that spends the last second.
  const drop = (seconds: number) => ({ seconds, answer: DROPPED });
  const healthy = { seconds: 1, answer: INSPECTED };
  const outcomes = await timed(
    [drop(30), healthy, drop(30), healthy, drop(29), healthy, drop(30), healthy],
    5,
  );
  expect(outcomes.map(({ calls }) => calls)).toEqual([2, 2, 2, 1, 1]);
  expect(outcomes.map(({ result }) => Result.isSuccess(result))).toEqual([true, true, true, false, true]);
});

test("a healthy query is not cut short by what is left of the wait", async () => {
  // Given 89 of the 90 seconds lost, and a query that needs three.
  const outcomes = await timed(
    [
      { seconds: 30, answer: DROPPED },
      { seconds: 30, answer: DROPPED },
      { seconds: 29, answer: DROPPED },
      { seconds: 3, answer: INSPECTED },
    ],
    1,
  );
  expect(outcomes.map(({ result, calls }) => ({ result, calls }))).toEqual([
    { result: Result.succeed("running"), calls: 4 },
  ]);
});

test("with WSL dead, each query after the wait is used up tries once and names WSL", async () => {
  const outcomes = await timed([{ seconds: 30, answer: DROPPED }], 4);
  for (const { result } of outcomes) {
    expect(Result.isFailure(result) && result.failure).toMatchObject({
      message: expect.stringContaining("(WSL) stopped answering"),
      remediation: expect.stringContaining("not a problem with your app"),
    });
  }
  const [first, ...later] = outcomes;
  expect(first?.calls).toBe(3);
  expect(first?.elapsed).toBeLessThanOrEqual(92_000);
  expect(later.map(({ calls }) => calls)).toEqual([1, 1, 1]);
  for (const { elapsed } of later) expect(elapsed).toBeLessThanOrEqual(35_000);
});

test("a WSL call that never returns is stopped at the cap", async () => {
  let killed = false;
  const { inspect } = makeSystemPodmanMachineRunner(
    "podman",
    "lando",
    "win32",
    () => ({
      stdout: null,
      stderr: null,
      exited: new Promise(() => {}),
      kill: () => {
        killed = true;
      },
    }),
    {},
  );
  const result = await run(inspect);
  expect(Result.isFailure(result) && result.failure.message).toContain("(WSL) stopped answering");
  expect(killed).toBe(true);
});

test("any other query failure is final", async () => {
  const { runner, calls } = scripted([REFUSED, INSPECTED]);
  expect(Result.isFailure(await run(runner.inspect))).toBe(true);
  expect(calls).toHaveLength(1);
});

test("a machine import that WSL dropped names WSL, not missing virtualization", async () => {
  const { runner } = scripted([
    { ...DROPPED_DIRECT, stderr: `Error: the WSL import of guest OS failed: ${DROPPED.stderr}` },
  ]);
  const result = await run(runner.create);
  expect(Result.isFailure(result) && result.failure.message).toContain("(WSL) stopped answering");
});

test("a WSL failure with its own error code is shown and not called a dropped call", async () => {
  const code = "Wsl/Service/CreateInstance/MountVhd/ERROR_FILE_NOT_FOUND";
  const { runner, calls } = scripted([
    { ...DROPPED, stdout: [...`The system cannot find the file.\r\nError code: ${code}\r\n`].join("\0") },
    INSPECTED,
  ]);
  const result = await run(runner.inspect);
  expect(Result.isFailure(result) && result.failure.message).toContain(code);
  expect(calls).toHaveLength(1);
});

test("a command that changes the machine never runs twice", async () => {
  const { runner, calls } = scripted([DROPPED, INSPECTED]);
  expect(Result.isFailure(await run(runner.teardown))).toBe(true);
  expect(calls).toHaveLength(1);
});

test("the creation time is read once until the machine is recreated", async () => {
  const configDir = await mkdtemp(join(tmpdir(), "lando-machine-config-"));
  try {
    const configFile = join(configDir, "lando.json");
    let created = "first";
    let reads = 0;
    const createMachine = async (value: string, at: Date) => {
      created = value;
      await writeFile(configFile, "{}");
      await utimes(configFile, at, at);
    };
    await createMachine("first", new Date(Date.now() - 60_000));
    const { createdAt = Effect.die("missing") } = makeSystemPodmanMachineRunner(
      "podman",
      "lando",
      "win32",
      () => {
        reads += 1;
        const output = JSON.stringify([{ Created: created, ConfigDir: { Path: configDir } }]);
        return { stdout: new Blob([output]).stream(), stderr: null, exited: Promise.resolve(0) };
      },
      {},
    );
    expect(
      await Effect.runPromise(Effect.replicateEffect(createdAt, 20, { concurrency: "unbounded" })),
    ).toEqual(Array(20).fill("first"));
    expect(reads).toBe(1);
    // When the machine is recreated in the middle of the command, the very next read sees it.
    await createMachine("second", new Date(Date.now() - 1_000));
    expect(await Effect.runPromise(createdAt)).toBe("second");
    expect(reads).toBe(2);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});
