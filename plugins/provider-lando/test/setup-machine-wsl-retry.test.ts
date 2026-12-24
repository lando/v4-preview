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

test("a query that keeps being dropped names WSL, and later queries do not wait again", async () => {
  // Given a WSL that drops every call after 30 seconds, as the real one does.
  let calls = 0;
  const elapsed: number[] = [];
  const failures: unknown[] = [];
  await Effect.runPromise(
    Effect.gen(function* () {
      const runner = makeSystemPodmanMachineRunner(
        "podman",
        "lando",
        "win32",
        () => {
          calls += 1;
          return {
            stdout: new Blob([""]).stream(),
            stderr: new Blob([DROPPED.stderr]).stream(),
            exited: Effect.runPromise(Effect.sleep("30 seconds").pipe(Effect.provideContext(context))).then(
              () => DROPPED.exitCode,
            ),
          };
        },
        {},
      );
      const context = yield* Effect.context<never>();
      for (const query of [runner.inspect, runner.inspect, runner.createdAt ?? Effect.die("missing")]) {
        const before = yield* Clock.currentTimeMillis;
        const fiber = yield* Effect.forkChild(Effect.result(query));
        while (fiber.pollUnsafe() === undefined) {
          yield* Effect.promise(() => Bun.sleep(1));
          yield* TestClock.adjust("250 millis");
        }
        const result = yield* Fiber.join(fiber);
        elapsed.push((yield* Clock.currentTimeMillis) - before);
        if (Result.isFailure(result)) failures.push(result.failure);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );
  // Then the three queries together waited about 90 seconds and each one blames WSL.
  expect(failures).toHaveLength(3);
  for (const failure of failures) {
    expect(failure).toMatchObject({ message: expect.stringContaining("(WSL) stopped answering") });
    expect(failure).toMatchObject({ remediation: expect.stringContaining("not a problem with your app") });
  }
  expect(elapsed.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(91_000);
  expect(calls).toBeLessThanOrEqual(4);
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
      await Effect.runPromise(Effect.all(Array(20).fill(createdAt), { concurrency: "unbounded" })),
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
