import { readFile, readdir, stat } from "node:fs/promises";
import type { HostTeardownResult } from "@lando/sdk/plugins";
import { PerformanceStoreCleanupError } from "./workflow-performance-stores.ts";

const isAbsentProcessError = (cause: unknown): boolean =>
  cause instanceof Error &&
  "code" in cause &&
  (cause.code === "ENOENT" || cause.code === "EACCES" || cause.code === "EPERM");

export const waitForPerformanceRuntimeStop = async (input: {
  readonly terminate: () => Promise<HostTeardownResult>;
  readonly stopped: () => Promise<boolean>;
  readonly timeoutMs: number;
}) => {
  const result = await input.terminate();
  if (result.state !== "stopped" || result.pid === undefined)
    throw new PerformanceStoreCleanupError(
      "Runtime ownership/termination was not confirmed; retaining stores",
    );
  await waitForPerformanceRuntimeQuiescence(input.stopped, input.timeoutMs);
};

export const waitForPerformanceRuntimeQuiescence = async (
  stopped: () => Promise<boolean>,
  timeoutMs: number,
): Promise<void> => {
  const deadline = performance.now() + timeoutMs;
  while (!(await stopped())) {
    if (performance.now() >= deadline)
      throw new PerformanceStoreCleanupError(
        "Runtime did not stop before cleanup deadline; retaining stores",
      );
    await Bun.sleep(Math.min(50, Math.max(0, deadline - performance.now())));
  }
};

export const performanceRuntimeStopped = async (roots: readonly string[]): Promise<boolean> => {
  const uid = process.getuid?.();
  if (uid === undefined) throw new PerformanceStoreCleanupError("Cannot establish process ownership");
  for (const entry of await readdir("/proc")) {
    if (!/^\d+$/u.test(entry) || Number(entry) === process.pid) continue;
    try {
      if ((await stat(`/proc/${entry}`)).uid !== uid) continue;
      const cmdline = await readFile(`/proc/${entry}/cmdline`, "utf8");
      if (roots.some((root) => cmdline.includes(root))) return false;
    } catch (cause) {
      if (!isAbsentProcessError(cause)) throw cause;
    }
  }
  const mounts = await readFile("/proc/self/mountinfo", "utf8");
  return !roots.some((root) => mounts.includes(root.replaceAll(" ", "\\040")));
};
