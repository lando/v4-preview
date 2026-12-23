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
const colocatedGroups: readonly (readonly string[])[] = [
  [
    `${GENERATED_GUIDES}/laravel-testing/laravel-tests.test.ts`,
    `${GENERATED_GUIDES}/statamic-workflow/statamic-site.test.ts`,
  ],
];

interface GuideE2eShardInput {
  readonly root: string;
  /** Every generated `[e2e]` scenario, which the recorded timings are checked against. */
  readonly inventory: readonly string[];
  readonly files: readonly string[];
  readonly shard: { readonly index: number; readonly count: number };
  /** Changed-guide scenarios added to `files`, with the weight each gets until CI has timed it. */
  readonly extraWeights?: ReadonlyMap<string, number>;
}

// Each CI leg gets a greedy longest-first share of the recorded scenario durations in
// GUIDE_E2E_TIMINGS_FILE (refresh it with scripts/update-guide-e2e-timings.ts). A
// co-located group is planned as its first selected file carrying the group's total time.
export const selectGuideE2eShard = async ({
  root,
  inventory,
  files,
  shard,
  extraWeights = new Map(),
}: GuideE2eShardInput): Promise<readonly string[]> => {
  const timings = parseTestTimings(
    await Bun.file(join(root, GUIDE_E2E_TIMINGS_FILE)).json(),
    GUIDE_E2E_TIMINGS_FILE,
  );
  const known = new Set(inventory);
  const stale = [...timings.keys()].filter((file) => !known.has(file));
  if (stale.length > 0) {
    throw new Error(
      `Timed scenarios missing from the [e2e] inventory: ${stale.join(", ")}. Regenerate guides or refresh ${GUIDE_E2E_TIMINGS_FILE}.`,
    );
  }
  const missing = colocatedGroups.flat().filter((file) => !known.has(file));
  if (missing.length > 0) {
    throw new Error(
      `Co-located scenarios missing from the [e2e] inventory: ${missing.join(", ")}. Regenerate guides or update the co-located groups.`,
    );
  }
  const median = medianTiming(files, timings);
  // An untimed changed scenario weighs at least the median.
  const weight = (file: string): number =>
    timings.get(file) ?? Math.max(median, extraWeights.get(file) ?? median);
  const selected = new Set([...files, ...extraWeights.keys()]);
  const groups = new Map<string, readonly string[]>();
  for (const group of colocatedGroups) {
    const members = group.filter((file) => selected.has(file));
    const [lead] = members;
    if (lead === undefined) continue;
    groups.set(lead, members);
    for (const file of members) selected.delete(file);
  }
  for (const file of selected) groups.set(file, [file]);
  const unitTimings = new Map(
    [...groups].map(([lead, members]) => [lead, members.reduce((total, file) => total + weight(file), 0)]),
  );
  const planned = planTimedShards([...groups.keys()], shard.count, unitTimings)[shard.index - 1];
  if (planned === undefined) throw new RangeError(`shard index ${shard.index} is not in the plan`);
  return planned.files.flatMap((file) => groups.get(file) ?? []).sort();
};
