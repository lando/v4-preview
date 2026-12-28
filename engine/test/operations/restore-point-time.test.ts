import { afterEach, expect, test } from "bun:test";
import { DateTime, Effect } from "effect";
import { TestClock } from "effect/testing";
import { restorePointTime } from "../../src/operations/upgrade-restore-remediation.ts";

const { TZ } = process.env;
afterEach(() => {
  if (TZ === undefined) Reflect.deleteProperty(process.env, "TZ");
  else process.env.TZ = TZ;
});

test.each([
  ["America/New_York", "2027-01-10T12:00:00Z", "Dec 31, 2026, 20:00"],
  ["America/New_York", "2027-01-01T03:00:00Z", "Dec 31, 20:00"],
  ["UTC", "2027-01-10T12:00:00Z", "Jan 1, 01:00"],
])("in %s at %s, the year shows only when it isn't the user's current one", async (zone, now, expected) => {
  process.env.TZ = zone;
  const text = await Effect.runPromise(
    TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(now))).pipe(
      Effect.andThen(restorePointTime("2027-01-01T01:00:00Z")),
      Effect.provide(TestClock.layer()),
    ),
  );
  expect(text).toBe(expected);
});
