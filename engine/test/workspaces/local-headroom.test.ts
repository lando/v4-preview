import { expect, test } from "bun:test";
import { availableParallelism, totalmem } from "node:os";
import { FilePermissionError } from "@lando/sdk/errors";
import { Effect, Layer } from "effect";
import { layer as fileSystemLayer } from "../../src/services/file-system.ts";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import {
  HostHeadroom,
  cgroupMemoryLimits,
  memAvailableBytes,
  sampleHeadroom,
  sampleHeadroomOn,
  vmStatAvailableBytes,
  windowsMemoryStatusAvailableBytes,
} from "../../src/workspaces/local/headroom.ts";

const services = Layer.merge(fileSystemLayer, BunProcessRunner.layer);

const run = <A>(
  effect: Effect.Effect<
    A,
    never,
    import("@lando/sdk/services").FileSystem | import("@lando/sdk/services").ProcessRunner
  >,
) => Effect.runPromise(effect.pipe(Effect.provide(services)));

test("reads MemAvailable into bytes and ignores a missing line", () => {
  expect(memAvailableBytes("MemTotal: 16384 kB\nMemFree: 1024 kB\nMemAvailable: 8192 kB\n")).toBe(
    8192 * 1024,
  );
  expect(memAvailableBytes("MemTotal: 16384 kB\n")).toBeUndefined();
  expect(memAvailableBytes("MemAvailable: not-a-number kB\n")).toBeUndefined();
});

test("parses Linux cgroup v2 memory limits and ignores unlimited or invalid values", () => {
  const GiB = 1024 ** 3;
  expect(cgroupMemoryLimits(`${4 * GiB}\n`, `${GiB}\n`)).toEqual({
    limitBytes: 4 * GiB,
    availableBytes: 3 * GiB,
  });
  expect(cgroupMemoryLimits(`${2 * GiB}\n`, `${3 * GiB}\n`)).toEqual({
    limitBytes: 2 * GiB,
    availableBytes: 0,
  });
  expect(cgroupMemoryLimits("max\n", "1024\n")).toBeUndefined();
  expect(cgroupMemoryLimits("0\n", "0\n")).toBeUndefined();
  expect(cgroupMemoryLimits("invalid\n", "1024\n")).toBeUndefined();
  expect(cgroupMemoryLimits("1024\n", "invalid\n")).toBeUndefined();
});

test("parses macOS vm_stat free, inactive, and speculative pages without double-counting purgeable", () => {
  const appleSilicon = [
    "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
    "Pages free:                               1000.",
    "Pages active:                            50000.",
    "Pages inactive:                          20000.",
    "Pages speculative:                         500.",
    "Pages wired down:                        30000.",
    "Pages purgeable:                          4000.",
  ].join("\n");
  expect(vmStatAvailableBytes(appleSilicon)).toBe((1000 + 20000 + 500) * 16384);

  const withoutSpeculative = [
    "Mach Virtual Memory Statistics: (page size of 4096 bytes)",
    "Pages free: 100.",
    "Pages inactive: 200.",
  ].join("\n");
  expect(vmStatAvailableBytes(withoutSpeculative)).toBe(300 * 4096);

  expect(
    vmStatAvailableBytes("Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 10.\n"),
  ).toBeUndefined();
  expect(vmStatAvailableBytes("Pages free: 10.\nPages inactive: 20.\n")).toBeUndefined();
  expect(
    vmStatAvailableBytes(
      "Mach Virtual Memory Statistics: (page size of 0 bytes)\nPages free: 10.\nPages inactive: 20.\n",
    ),
  ).toBeUndefined();
});

test("reads ullAvailPhys from a Windows MEMORYSTATUSEX buffer", () => {
  const buffer = new Uint8Array(64);
  const view = new DataView(buffer.buffer);
  view.setUint32(0, 64, true);
  view.setBigUint64(8, BigInt(16 * 1024 ** 3), true);
  view.setBigUint64(16, BigInt(6 * 1024 ** 3), true);
  expect(windowsMemoryStatusAvailableBytes(buffer)).toBe(6 * 1024 ** 3);
  expect(windowsMemoryStatusAvailableBytes(new Uint8Array(32))).toBeUndefined();
});

test("samples CPUs, total memory, load average, and Linux available memory with cgroup v2 clamping", async () => {
  const GiB = 1024 ** 3;
  const unlimited = await run(
    sampleHeadroomOn("linux", {
      readFile: (path) =>
        path === "/proc/meminfo"
          ? Effect.succeed("MemAvailable: 4096 kB\n")
          : path === "/sys/fs/cgroup/memory.max"
            ? Effect.succeed("max\n")
            : Effect.succeed("1024\n"),
      loadAverage1m: () => 1.25,
    }),
  );
  expect(unlimited).toEqual({
    detectedCpus: availableParallelism(),
    detectedMemoryBytes: totalmem(),
    loadAverage1m: 1.25,
    availableMemoryBytes: 4096 * 1024,
  });

  const cgroupClamped = await run(
    sampleHeadroomOn("linux", {
      detectedMemoryBytes: () => 32 * GiB,
      readFile: (path) =>
        path === "/proc/meminfo"
          ? Effect.succeed(`MemAvailable: ${16 * 1024 ** 2} kB\n`)
          : path === "/sys/fs/cgroup/memory.max"
            ? Effect.succeed(`${4 * GiB}\n`)
            : Effect.succeed(`${3 * GiB}\n`),
      loadAverage1m: () => 0.5,
    }),
  );
  expect(cgroupClamped).toEqual({
    detectedCpus: availableParallelism(),
    detectedMemoryBytes: 4 * GiB,
    loadAverage1m: 0.5,
    availableMemoryBytes: GiB,
  });

  expect(await run(sampleHeadroom)).toMatchObject({
    detectedCpus: availableParallelism(),
  });
});

test("samples macOS and Windows available memory and omits load average on Windows", async () => {
  const darwin = await run(
    sampleHeadroomOn("darwin", {
      readFile: () => Effect.die(new Error("must not read /proc/meminfo on macOS")),
      readVmStat: Effect.succeed(
        "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 10.\nPages inactive: 20.\nPages speculative: 5.\n",
      ),
      loadAverage1m: () => 0.75,
    }),
  );
  expect(darwin).toEqual({
    detectedCpus: availableParallelism(),
    detectedMemoryBytes: totalmem(),
    loadAverage1m: 0.75,
    availableMemoryBytes: 35 * 16384,
  });

  const win32 = await run(
    sampleHeadroomOn("win32", {
      readFile: () => Effect.die(new Error("must not read /proc/meminfo on Windows")),
      loadAverage1m: () => 99,
      readWindowsMemoryStatus: async () => (buffer) => {
        const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        expect(view.getUint32(0, true)).toBe(64);
        view.setBigUint64(16, BigInt(5 * 1024 ** 3), true);
        return 1;
      },
    }),
  );
  expect(win32).toEqual({
    detectedCpus: availableParallelism(),
    detectedMemoryBytes: totalmem(),
    availableMemoryBytes: 5 * 1024 ** 3,
  });
  expect(win32.loadAverage1m).toBeUndefined();

  const win32Failed = await run(
    sampleHeadroomOn("win32", {
      readWindowsMemoryStatus: async () => () => 0,
    }),
  );
  expect(win32Failed.availableMemoryBytes).toBeUndefined();

  const win32Thrown = await run(
    sampleHeadroomOn("win32", {
      readWindowsMemoryStatus: async () => {
        throw new Error("kernel32 unavailable");
      },
    }),
  );
  expect(win32Thrown.availableMemoryBytes).toBeUndefined();
});

test("leaves available memory out when the platform reading is unavailable and honors injected HostHeadroom", async () => {
  const unreadable = await run(
    sampleHeadroomOn("linux", {
      readFile: () => Effect.fail(new FilePermissionError({ message: "unreadable", path: "/proc/meminfo" })),
      loadAverage1m: () => 0.5,
    }),
  );
  expect(unreadable).toEqual({
    detectedCpus: availableParallelism(),
    detectedMemoryBytes: totalmem(),
    loadAverage1m: 0.5,
  });

  const injected = await run(
    sampleHeadroom.pipe(
      Effect.provide(
        HostHeadroom.layerWith(
          Effect.succeed({
            detectedCpus: 2,
            detectedMemoryBytes: 4 * 1024 ** 3,
            availableMemoryBytes: 1024 ** 3,
          }),
        ),
      ),
    ),
  );
  expect(injected).toEqual({
    detectedCpus: 2,
    detectedMemoryBytes: 4 * 1024 ** 3,
    availableMemoryBytes: 1024 ** 3,
  });
});
