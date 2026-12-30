import { expect, test } from "bun:test";
import { availableParallelism, totalmem } from "node:os";
import { FilePermissionError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { layer as fileSystemLayer } from "../../src/services/file-system.ts";
import { memAvailableBytes, sampleHeadroom, sampleHeadroomOn } from "../../src/workspaces/local/headroom.ts";

const run = <A>(effect: Effect.Effect<A, never, import("@lando/sdk/services").FileSystem>) =>
  Effect.runPromise(effect.pipe(Effect.provide(fileSystemLayer)));

test("reads MemAvailable into bytes and ignores a missing line", () => {
  expect(memAvailableBytes("MemTotal: 16384 kB\nMemFree: 1024 kB\nMemAvailable: 8192 kB\n")).toBe(
    8192 * 1024,
  );
  expect(memAvailableBytes("MemTotal: 16384 kB\n")).toBeUndefined();
  expect(memAvailableBytes("MemAvailable: not-a-number kB\n")).toBeUndefined();
});

test("samples CPUs, total memory, and Linux available memory", async () => {
  const sample = await run(sampleHeadroomOn("linux", () => Effect.succeed("MemAvailable: 4096 kB\n")));
  expect(sample).toEqual({
    detectedCpus: availableParallelism(),
    detectedMemoryBytes: totalmem(),
    availableMemoryBytes: 4096 * 1024,
  });
  expect(await run(sampleHeadroom)).toMatchObject({
    detectedCpus: availableParallelism(),
    detectedMemoryBytes: totalmem(),
  });
});

test("leaves available memory out on another host and when the reading is unavailable", async () => {
  const other = await run(sampleHeadroomOn("darwin", () => Effect.die(new Error("must not read meminfo"))));
  expect(other).toEqual({
    detectedCpus: availableParallelism(),
    detectedMemoryBytes: totalmem(),
  });
  const unreadable = await run(
    sampleHeadroomOn("linux", () =>
      Effect.fail(new FilePermissionError({ message: "unreadable", path: "/proc/meminfo" })),
    ),
  );
  expect(unreadable).toEqual(other);
});
