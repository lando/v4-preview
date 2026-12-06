import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTestTimings } from "./test-timing-data.ts";

export const SHARD_TIMING_ARTIFACT = "unit-test-timings";
export const SHARD_TIMING_FILENAME = `${SHARD_TIMING_ARTIFACT}.json`;

export const shardTimingWarnings = (
  measured: ReadonlyMap<string, number>,
  baseline: ReadonlyMap<string, number>,
  runner: string,
): readonly string[] => {
  const warnings: string[] = [];
  const ratios: number[] = [];
  for (const [file, elapsed] of measured) {
    const expected = baseline.get(file);
    if (expected === undefined) continue;
    if (elapsed > 30_000 && elapsed > 2 * expected) {
      warnings.push(
        `${file} took ${(elapsed / 1000).toFixed(1)}s (baseline ${(expected / 1000).toFixed(1)}s).`,
      );
    }
    // Sub-100ms files make the ratio sensitive to millisecond rounding and startup jitter.
    if (expected >= 100) ratios.push(elapsed / expected);
  }
  ratios.sort((a, b) => a - b);
  if (ratios.length >= 10) {
    const middle = (ratios.length - 1) / 2;
    const median = ((ratios[Math.floor(middle)] ?? 0) + (ratios[Math.ceil(middle)] ?? 0)) / 2;
    if (median > 5) {
      warnings.push(
        `Degraded runner ${runner}: median test-file duration was ${median.toFixed(1)}x baseline across ${ratios.length} files.`,
      );
    }
  }
  return warnings;
};

const warn = (message: string): void => {
  console.error(
    `::warning::${message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A")}`,
  );
};

type ShardTimingOutput = {
  readonly path: string;
  readonly revision: string;
  readonly runner: string;
};

export const runMeasuredUnitShard = async (
  run: (timingsPath?: string) => Promise<number>,
  baseline: ReadonlyMap<string, number>,
  output: ShardTimingOutput,
): Promise<number> => {
  let directory: string;
  try {
    directory = await mkdtemp(join(tmpdir(), "lando-unit-shard-timings-"));
  } catch (error) {
    warn(`Could not initialize shard timings: ${error}`);
    return run();
  }

  const path = join(directory, "measured.json");
  try {
    const exitCode = await run(path);
    try {
      const measured = parseTestTimings(await Bun.file(path).json(), path);
      for (const warning of shardTimingWarnings(measured, baseline, output.runner)) warn(warning);
      await Bun.write(
        output.path,
        JSON.stringify({ version: 1, revision: output.revision, files: Object.fromEntries(measured) }),
      );
    } catch (error) {
      warn(`Could not report shard timings: ${error}`);
    }
    return exitCode;
  } finally {
    await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
      warn(`Could not remove temporary shard timings: ${error}`);
    });
  }
};
