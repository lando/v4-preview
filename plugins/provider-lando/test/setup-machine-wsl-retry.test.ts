import { expect, test } from "bun:test";
import { Effect, Fiber, Result } from "effect";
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
  let running = 0;
  let overlapped = false;
  const spawn: MachineSpawn = (argv) => {
    const next = script[Math.min(calls.length, script.length - 1)] ?? INSPECTED;
    calls.push([...argv]);
    running += 1;
    overlapped ||= running > 1;
    return {
      stdout: new Blob([next.stdout]).stream(),
      stderr: new Blob([next.stderr]).stream(),
      exited: Bun.sleep(1).then(() => {
        running -= 1;
        return next.exitCode;
      }),
    };
  };
  const runner = makeSystemPodmanMachineRunner("podman", "lando", "win32", spawn, {});
  return { runner, calls, overlapped: () => overlapped };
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

test("a machine query that keeps being dropped fails with Podman's own error", async () => {
  const { runner, calls } = scripted([DROPPED]);
  const result = await run(runner.inspect);
  expect(Result.isFailure(result) && result.failure.message).toContain("exit status 0xffffffff");
  expect(calls).toHaveLength(3);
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

test("podman machine commands never overlap", async () => {
  const { runner, calls, overlapped } = scripted([INSPECTED]);
  await Effect.runPromise(
    Effect.all([runner.inspect, runner.start, runner.createdAt ?? Effect.void, runner.inspect], {
      concurrency: "unbounded",
    }),
  );
  expect(calls).toHaveLength(4);
  expect(overlapped()).toBe(false);
});
