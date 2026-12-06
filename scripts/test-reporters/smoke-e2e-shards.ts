import { join } from "node:path";
import {
  GUIDE_E2E_TIMINGS_FILE,
  medianTiming,
  parseTestTimings,
  planTimedShards,
} from "../test-timing-data.ts";

export const GENERATED_GUIDES = "test/scenarios/generated/guides";

// The Statamic guide reuses the Laravel recipe's PHP image and Composer cache. In CI it
// took 60-110 s on a leg that ran laravel-testing first and 150-205 s on one that did not.
const smokeE2eColocated: readonly (readonly [string, ...string[]])[] = [
  [
    `${GENERATED_GUIDES}/laravel-testing/laravel-tests.test.ts`,
    `${GENERATED_GUIDES}/statamic-workflow/statamic-site.test.ts`,
  ],
];

// Each CI leg gets a greedy longest-first share of the recorded scenario durations in
// GUIDE_E2E_TIMINGS_FILE (refresh it with scripts/update-guide-e2e-timings.ts). A
// co-located group is planned as its first file carrying the group's total time.
export const selectSmokeE2eShard = async (
  files: readonly string[],
  root: string,
  shard: { readonly index: number; readonly count: number },
): Promise<readonly string[]> => {
  const timings = parseTestTimings(
    await Bun.file(join(root, GUIDE_E2E_TIMINGS_FILE)).json(),
    GUIDE_E2E_TIMINGS_FILE,
  );
  const stale = [...timings.keys()].filter((file) => !files.includes(file));
  if (stale.length > 0) {
    throw new Error(
      `Timed scenarios missing from the @smoke [e2e] inventory: ${stale.join(", ")}. Regenerate guides or refresh ${GUIDE_E2E_TIMINGS_FILE}.`,
    );
  }
  const missing = smokeE2eColocated.flat().filter((file) => !files.includes(file));
  if (missing.length > 0) {
    throw new Error(
      `Co-located scenarios missing from the @smoke [e2e] inventory: ${missing.join(", ")}. Regenerate guides or update the co-located groups.`,
    );
  }
  const groups = new Map(smokeE2eColocated.map((group) => [group[0], group]));
  const grouped = new Set(smokeE2eColocated.flat());
  const units = files.filter((file) => groups.has(file) || !grouped.has(file));
  // An untimed group member weighs the median, as an untimed file on its own would.
  const median = medianTiming(files, timings);
  const unitTimings = new Map(timings);
  for (const [lead, group] of groups) {
    unitTimings.set(
      lead,
      group.reduce((total, file) => total + (timings.get(file) ?? median), 0),
    );
  }
  const selected = planTimedShards(units, shard.count, unitTimings)[shard.index - 1];
  if (selected === undefined) throw new RangeError(`shard index ${shard.index} is not in the plan`);
  return selected.files.flatMap((file) => groups.get(file) ?? [file]).sort();
};
