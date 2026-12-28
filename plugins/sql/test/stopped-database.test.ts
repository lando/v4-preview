import { describe, expect, test } from "bun:test";
import type { DataReplacement, DatabaseState } from "../src/recovery-target.ts";
import { type SeriesRestorePlan, startAfterRestore } from "../src/restore-data-series.ts";
import { describeState } from "../src/stopped-database.ts";

const plan = {
  desiredSeries: { anySeries: false },
  restoredSeries: "8.0",
  service: "db",
  startCommands: ["lando app:config:set services.db.type mysql:8.0", "lando start"],
} as unknown as SeriesRestorePlan;
const source = { id: "snap" } as never;
const series = { kind: "series", source, plan } as const;
const unverified = { kind: "series", source, plan: { ...plan, restoredSeries: undefined } } as const;
const exact = { kind: "exact", source, takesAnySeries: false } as const;

const STATES: readonly DatabaseState[] = ["running", "restarted", "stopped", "still-stopped"];
const START = "Run `lando start` to start it.";
const FINISHES = "Run `lando start` to finish or discard the restore.";
const REMOVED =
  "its volume was removed while Lando was restoring it. Check what removed it. `lando start` creates an empty database.";
const REPLACED =
  "its volume was replaced by another one while Lando was restoring it. Check what replaced it before you use db again.";

/** What each state says, by how far replacing the data got. Nothing means the error already says it all. */
const EXPECTED: Record<DataReplacement, Record<DatabaseState, string | undefined>> = {
  none: {
    running: undefined,
    restarted: "db is running again. Its data is unchanged.",
    stopped: `db is stopped. Lando did not change its data. ${START}`,
    "still-stopped": undefined,
  },
  earlier: {
    running: undefined,
    restarted: "db is running again.",
    stopped: `db is stopped. ${START}`,
    "still-stopped": undefined,
  },
  attempted: {
    running: `db is running, but its data may be incomplete. ${FINISHES}`,
    restarted: `db is running, but its data may be incomplete. ${FINISHES}`,
    stopped: `db is stopped, and its data may be incomplete. ${FINISHES}`,
    "still-stopped": `db is stopped, and its data may be incomplete. ${FINISHES}`,
  },
  "volume-absent": {
    running: `db is running, but ${REMOVED}`,
    restarted: `db is running, but ${REMOVED}`,
    stopped: `db is stopped, and ${REMOVED}`,
    "still-stopped": `db is stopped, and ${REMOVED}`,
  },
  "generation-changed": {
    running: `db is running, but ${REPLACED}`,
    restarted: `db is running, but ${REPLACED}`,
    stopped: `db is stopped, and ${REPLACED}`,
    "still-stopped": `db is stopped, and ${REPLACED}`,
  },
  replaced: {
    running: "db is running on the snapshot's data.",
    restarted: "db is running on the snapshot's data.",
    stopped: `db is stopped and holds the snapshot's data. ${START}`,
    "still-stopped": `db is stopped and holds the snapshot's data. ${START}`,
  },
};

const line = (input: Parameters<typeof describeState>[0]) => {
  const described = describeState(input);
  return described === undefined ? undefined : [described.state, described.next].filter(Boolean).join(" ");
};

describe("what a failed or cancelled command says about the database", () => {
  test.each(
    (["none", "earlier", "attempted", "volume-absent", "generation-changed", "replaced"] as const).flatMap(
      (replacement) => STATES.map((state) => ({ replacement, state })),
    ),
  )("replacement $replacement, database $state", ({ replacement, state }) => {
    expect(line({ service: "db", state, replacement, restore: exact })).toBe(EXPECTED[replacement][state]);
  });

  test("an old copy that Lando could not remove is not left unsaid", () => {
    const input = { service: "db", state: "stopped", replacement: "replaced", restore: exact } as const;
    expect(line({ ...input, oldCopy: "kept" })).toBe(
      `db is stopped and holds the snapshot's data. The old data still takes up disk space until the next \`lando start\`. ${START}`,
    );
    expect(line({ ...input, oldCopy: "removed" })).toBe(EXPECTED.replaced.stopped);
  });

  test.each([
    ["the snapshot's series", series, startAfterRestore(plan)],
    ["a series nobody verified", unverified, startAfterRestore(unverified.plan)],
    ["a seed", undefined, START],
  ] as const)("complete data of %s names how to start it", (_title, restore, next) => {
    expect(line({ service: "db", state: "stopped", replacement: "replaced", restore })).toBe(
      `db is stopped and holds the snapshot's data. ${next}`,
    );
  });
});
