import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Cron, DateTime, Result, Schema } from "effect";

import { scheduleCron, scheduleExpression } from "../src/cadence.ts";
import { formatNextRun, nextRunAt } from "../src/next-run.ts";

// The table is shared with the container helper's Go scheduler, so the listing
// and the scheduler agree on every schedule's text and occurrences.
const tablePath = join(
  import.meta.dirname,
  "../../../core/container-helper/testdata/schedule-occurrences.json",
);

const Values = Schema.Array(Schema.Number);
const OccurrenceTable = Schema.Struct({
  parse: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      schedule: Schema.String,
      accepted: Schema.NullOr(
        Schema.Struct({
          seconds: Values,
          minutes: Values,
          hours: Values,
          days: Values,
          months: Values,
          weekdays: Values,
          bothDays: Schema.Boolean,
        }),
      ),
    }),
  ),
  next: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      every: Schema.String,
      schedule: Schema.String,
      policy: Schema.Literals(["both", "earlier"]),
      zone: Schema.String,
      after: Schema.String,
      instants: Schema.Array(Schema.String),
    }),
  ),
});

const table = Schema.decodeUnknownSync(OccurrenceTable)(await Bun.file(tablePath).json());

describe("schedule text parsing matches the shared occurrence table", () => {
  for (const row of table.parse) {
    test(`${row.accepted === null ? "rejects" : "accepts"} ${row.schedule} (${row.name})`, () => {
      const parsed = Cron.parse(row.schedule);
      if (row.accepted === null) {
        expect(Result.isFailure(parsed)).toBe(true);
        return;
      }
      if (Result.isFailure(parsed)) throw parsed.failure;
      const { bothDays, ...sets } = row.accepted;
      expect(Cron.Equivalence(parsed.success, Cron.make({ ...sets, and: bothDays }))).toBe(true);
    });
  }
});

describe("next runs match the shared occurrence table", () => {
  for (const row of table.next) {
    test(`${row.every} in ${row.zone} after ${row.after} (${row.name})`, () => {
      expect(scheduleExpression(row.every)).toBe(row.schedule);
      expect(scheduleCron(row.schedule, row.zone)?.onDstOverlap).toBe(row.policy);
      const instants: Array<string> = [];
      let now: DateTime.Utc | undefined = DateTime.makeUnsafe(row.after);
      // A row with no instants still takes one step, which must find no run.
      for (let step = 0; step < Math.max(row.instants.length, 1) && now !== undefined; step += 1) {
        now = nextRunAt(row.every, now, row.zone);
        const formatted = formatNextRun(now);
        if (formatted !== undefined) instants.push(formatted);
      }
      expect(instants).toEqual([...row.instants]);
    });
  }
});
