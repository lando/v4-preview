import { availableParallelism, loadavg, totalmem } from "node:os";
import { FileSystem, type FileSystemError, ProcessRunner } from "@lando/sdk/services";
import { Context, Effect, Layer, Option } from "effect";
import type { Headroom } from "../capabilities.ts";

/** Injectable host headroom sampler for local admission, quoting, and `workspace:budget`. */
export class HostHeadroom extends Context.Service<
  HostHeadroom,
  { readonly sample: Effect.Effect<Headroom> }
>()("@lando/engine/HostHeadroom") {
  static readonly layerWith = (sample: Effect.Effect<Headroom>) =>
    Layer.succeed(this, HostHeadroom.of({ sample }));
}

const WINDOWS_MEMORY_STATUS_EX_BYTES = 64;

/** Parses `MemAvailable` from Linux `/proc/meminfo` into bytes. */
export const memAvailableBytes = (text: string): number | undefined => {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/mu.exec(text);
  if (match?.[1] === undefined) return undefined;
  const bytes = Number(match[1]) * 1024;
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
};

/**
 * Parses Linux cgroup v2 `memory.max` and `memory.current` into finite limit and available bytes.
 * Returns `undefined` when unlimited (`max`) or unparseable.
 */
export const cgroupMemoryLimits = (
  maxText: string,
  currentText: string,
): { readonly limitBytes: number; readonly availableBytes: number } | undefined => {
  const maxTrimmed = maxText.trim();
  const currentTrimmed = currentText.trim();
  if (maxTrimmed === "max" || !/^\d+$/u.test(maxTrimmed) || !/^\d+$/u.test(currentTrimmed)) return undefined;
  const limit = BigInt(maxTrimmed);
  const current = BigInt(currentTrimmed);
  if (limit <= 0n || limit > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  const available = limit > current ? limit - current : 0n;
  return { limitBytes: Number(limit), availableBytes: Number(available) };
};

const vmStatPages = (text: string, label: string): bigint | undefined => {
  const match = new RegExp(`^Pages ${label}:\\s+(\\d+)\\.$`, "mu").exec(text);
  return match?.[1] === undefined ? undefined : BigInt(match[1]);
};

/**
 * Parses macOS `vm_stat` output into immediately available plus reclaimable memory bytes.
 * `vm_stat` already subtracts `speculative` from `Pages free`, so `free + inactive + speculative`
 * counts disjoint immediately reclaimable page pools without double-counting `purgeable`.
 */
export const vmStatAvailableBytes = (text: string): number | undefined => {
  const pageSizeMatch = /page size of (\d+) bytes/u.exec(text);
  if (pageSizeMatch?.[1] === undefined) return undefined;
  const pageSize = BigInt(pageSizeMatch[1]);
  if (pageSize <= 0n) return undefined;
  const free = vmStatPages(text, "free");
  const inactive = vmStatPages(text, "inactive");
  if (free === undefined || inactive === undefined) return undefined;
  const speculative = vmStatPages(text, "speculative") ?? 0n;
  const bytes = (free + inactive + speculative) * pageSize;
  return bytes >= 0n && bytes <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bytes) : undefined;
};

/** Reads `ullAvailPhys` (offset 16, uint64 LE) from a Windows `MEMORYSTATUSEX` buffer. */
export const windowsMemoryStatusAvailableBytes = (buffer: Uint8Array): number | undefined => {
  if (buffer.byteLength < WINDOWS_MEMORY_STATUS_EX_BYTES) return undefined;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const available = view.getBigUint64(16, true);
  return available <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(available) : undefined;
};

type WindowsGlobalMemoryStatus = (buffer: Uint8Array) => number;
let cachedWindowsMemoryStatusPromise: Promise<WindowsGlobalMemoryStatus | undefined> | undefined;

const loadWindowsGlobalMemoryStatus = (): Promise<WindowsGlobalMemoryStatus | undefined> => {
  cachedWindowsMemoryStatusPromise ??= (async () => {
    try {
      const { dlopen, ptr } = await import("bun:ffi");
      const { symbols } = dlopen("kernel32.dll", {
        GlobalMemoryStatusEx: { args: ["ptr"], returns: "i32" },
      });
      return (buffer: Uint8Array) => symbols.GlobalMemoryStatusEx(ptr(buffer));
    } catch {
      return undefined;
    }
  })();
  return cachedWindowsMemoryStatusPromise;
};

const sampleWindowsAvailableBytes = (
  callStatus: () => Promise<WindowsGlobalMemoryStatus | undefined> = loadWindowsGlobalMemoryStatus,
): Effect.Effect<number | undefined> =>
  Effect.tryPromise(async () => {
    const fn = await callStatus();
    if (fn === undefined) return undefined;
    const buffer = new Uint8Array(WINDOWS_MEMORY_STATUS_EX_BYTES);
    new DataView(buffer.buffer).setUint32(0, WINDOWS_MEMORY_STATUS_EX_BYTES, true);
    return fn(buffer) !== 0 ? windowsMemoryStatusAvailableBytes(buffer) : undefined;
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));

const sampleDarwinAvailableBytes = Effect.gen(function* () {
  const runner = yield* ProcessRunner;
  const result = yield* runner
    .run({ cmd: "/usr/bin/vm_stat", args: [], capture: true, timeoutMs: 2_000 })
    .pipe(Effect.catch(() => Effect.succeed(undefined)));
  return result !== undefined && result.exitCode === 0 ? vmStatAvailableBytes(result.stdout) : undefined;
});

export type HeadroomProbes = {
  readonly readFile?: (path: string) => Effect.Effect<string, FileSystemError, FileSystem>;
  readonly readVmStat?: Effect.Effect<string | undefined, never, ProcessRunner>;
  readonly readWindowsMemoryStatus?: () => Promise<WindowsGlobalMemoryStatus | undefined>;
  readonly detectedCpus?: () => number;
  readonly detectedMemoryBytes?: () => number;
  readonly loadAverage1m?: () => number;
};

export const sampleHeadroomOn = Effect.fnUntraced(function* (
  platform: NodeJS.Platform,
  probes: HeadroomProbes = {},
): Effect.fn.Return<Headroom, never, FileSystem | ProcessRunner> {
  const detectedCpus = (probes.detectedCpus ?? availableParallelism)();
  const rawMemoryBytes = (probes.detectedMemoryBytes ?? totalmem)();
  let detectedMemoryBytes =
    Number.isSafeInteger(rawMemoryBytes) && rawMemoryBytes >= 0 ? rawMemoryBytes : undefined;
  const load = platform === "win32" ? undefined : (probes.loadAverage1m ?? (() => loadavg()[0]))();

  let availableMemoryBytes: number | undefined;
  if (platform === "linux") {
    const read =
      probes.readFile ?? ((path: string) => Effect.flatMap(FileSystem, (files) => files.readText(path)));
    const safeRead = (path: string) => read(path).pipe(Effect.catch(() => Effect.succeed(undefined)));
    const [meminfo, cgroupMax, cgroupCurrent] = yield* Effect.all([
      safeRead("/proc/meminfo"),
      safeRead("/sys/fs/cgroup/memory.max"),
      safeRead("/sys/fs/cgroup/memory.current"),
    ]);
    availableMemoryBytes = meminfo === undefined ? undefined : memAvailableBytes(meminfo);
    const cgroup =
      cgroupMax !== undefined && cgroupCurrent !== undefined
        ? cgroupMemoryLimits(cgroupMax, cgroupCurrent)
        : undefined;
    if (cgroup !== undefined) {
      detectedMemoryBytes =
        detectedMemoryBytes === undefined
          ? cgroup.limitBytes
          : Math.min(detectedMemoryBytes, cgroup.limitBytes);
      availableMemoryBytes =
        availableMemoryBytes === undefined
          ? cgroup.availableBytes
          : Math.min(availableMemoryBytes, cgroup.availableBytes);
    }
  } else if (platform === "darwin") {
    availableMemoryBytes =
      probes.readVmStat === undefined
        ? yield* sampleDarwinAvailableBytes
        : yield* probes.readVmStat.pipe(
            Effect.map((text) => (text === undefined ? undefined : vmStatAvailableBytes(text))),
          );
  } else if (platform === "win32") {
    availableMemoryBytes = yield* sampleWindowsAvailableBytes(probes.readWindowsMemoryStatus);
  }

  return {
    ...(Number.isSafeInteger(detectedCpus) && detectedCpus >= 1 ? { detectedCpus } : {}),
    ...(detectedMemoryBytes === undefined ? {} : { detectedMemoryBytes }),
    ...(load !== undefined && Number.isFinite(load) && load >= 0 ? { loadAverage1m: load } : {}),
    ...(availableMemoryBytes === undefined ? {} : { availableMemoryBytes }),
  };
});

export const sampleHeadroom: Effect.Effect<Headroom, never, FileSystem | ProcessRunner> = Effect.gen(
  function* () {
    const injected = yield* Effect.serviceOption(HostHeadroom);
    if (Option.isSome(injected)) return yield* injected.value.sample;
    return yield* sampleHeadroomOn(process.platform);
  },
);
