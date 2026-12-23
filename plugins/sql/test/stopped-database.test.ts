import { describe, expect, test } from "bun:test";
import type { DataReplacement, DatabaseState } from "../src/recovery-target.ts";
import { type SeriesRestorePlan, startAfterRestore } from "../src/restore-data-series.ts";
import { describeState } from "../src/stopped-database.ts";

const plan = {
  desiredSeries: { anySeries: false },
  restoredSeries: "8.0",
  startCommands: ["lando app:config:set services.db.type mysql:8.0", "lando start"],
} as unknown as SeriesRestorePlan;
const source = { id: "snap" } as never;
const series = { kind: "series", source, plan } as const;
const unverified = { kind: "series", source, plan: { ...plan, restoredSeries: undefined } } as const;
const exact = { kind: "exact", source } as const;

const STATES: readonly DatabaseState[] = ["running", "restarted", "stopped", "still-stopped"];
const START = "Run `lando start` to start it.";
const AGAIN = "lando db:restore snap --service db";

/** What each state says, by how far replacing the data got. Nothing means the error already says it all. */
const EXPECTED: Record<DataReplacement, Record<DatabaseState, string | undefined>> = {
  none: {
    running: undefined,
    restarted: "db is running again. Its data is unchanged.",
    stopped: `db is stopped. Lando did not change its data. ${START}`,
    "still-stopped": undefined,
  },
  attempted: {
    running: `db is running, but its data may be incomplete. Run \`${AGAIN}\`, then \`lando start\`.`,
    restarted: `db is running, but its data may be incomplete. Run \`${AGAIN}\`, then \`lando start\`.`,
    stopped: `db is stopped, and its data may be incomplete. Run \`${AGAIN}\`, then \`lando start\`.`,
    "still-stopped": `db is stopped, and its data may be incomplete. Run \`${AGAIN}\`, then \`lando start\`.`,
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
    (["none", "attempted", "replaced"] as const).flatMap((replacement) =>
      STATES.map((state) => ({ replacement, state })),
    ),
  )("replacement $replacement, database $state", ({ replacement, state }) => {
    expect(line({ service: "db", state, replacement, restore: exact })).toBe(EXPECTED[replacement][state]);
  });

  test.each([
    ["replaced", series, `db is stopped and holds the snapshot's data. ${startAfterRestore(plan)}`],
    [
      "attempted",
      series,
      `db is stopped, and its data may be incomplete. Run \`${AGAIN}\`, then \`lando app:config:set services.db.type mysql:8.0\`, then \`lando start\`.`,
    ],
    [
      "attempted",
      unverified,
      `db is stopped, and its data may be incomplete. Run \`${AGAIN}\`. ${startAfterRestore(unverified.plan)}`,
    ],
    [
      "attempted",
      undefined,
      "db is stopped, and its data may be incomplete. The next `lando db:` command for db finishes replacing it.",
    ],
  ] as const)(
    "%s data names the commands of the restore that replaced it",
    (replacement, restore, expected) => {
      expect(line({ service: "db", state: "stopped", replacement, restore })).toBe(expected);
    },
  );
});
