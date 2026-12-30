import { availableParallelism, totalmem } from "node:os";
import { FileSystem, type FileSystemError } from "@lando/sdk/services";
import { Effect } from "effect";
import type { Headroom } from "../capabilities.ts";

/** Parses `MemAvailable` from Linux `/proc/meminfo` into bytes. */
export const memAvailableBytes = (text: string): number | undefined => {
  const match = /^MemAvailable:\s+(\d+)\s+kB$/mu.exec(text);
  if (match?.[1] === undefined) return undefined;
  const bytes = Number(match[1]) * 1024;
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
};

export const sampleHeadroomOn = Effect.fnUntraced(function* (
  platform: NodeJS.Platform,
  read: (path: string) => Effect.Effect<string, FileSystemError, FileSystem> = (path) =>
    Effect.flatMap(FileSystem, (files) => files.readText(path)),
): Effect.fn.Return<Headroom, never, FileSystem> {
  const sample = { detectedCpus: availableParallelism(), detectedMemoryBytes: totalmem() };
  if (platform !== "linux") return sample;
  const text = yield* read("/proc/meminfo").pipe(Effect.catch(() => Effect.succeed(undefined)));
  const availableMemoryBytes = text === undefined ? undefined : memAvailableBytes(text);
  return availableMemoryBytes === undefined ? sample : { ...sample, availableMemoryBytes };
});

export const sampleHeadroom = sampleHeadroomOn(process.platform);
