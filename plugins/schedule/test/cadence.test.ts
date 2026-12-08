import { describe, expect, test } from "bun:test";

import { scheduleCron, scheduleExpression } from "../src/cadence.ts";

// Mappings of each @every duration and named schedule, and the occurrences
// they produce, are rows of the shared table in schedule-occurrences.test.ts.
describe("schedule text", () => {
  test("cron fields become six single-spaced fields whatever separated them", () => {
    expect(scheduleExpression(" 0  6 *   * 1-5 ")).toBe("0 0 6 * * 1-5");
  });

  test("an @every that is malformed or not clock-aligned has no schedule text", () => {
    for (const every of ["@every 1h30m", "@every 1500ms", "@every 7m", "@every 0s", "@every 48h", "@every"]) {
      expect(scheduleExpression(every), every).toBeUndefined();
    }
  });

  test("a duration without @every and any field count other than five have no schedule text", () => {
    for (const every of ["5m", "@EVERY 5m", "not a cron", "0 0 0 * * *", "@fortnightly"]) {
      expect(scheduleExpression(every), every).toBeUndefined();
    }
  });
});

describe("schedule fall-back policy", () => {
  test("an unrestricted hour field runs in both passes of a repeated hour", () => {
    for (const schedule of ["0 */5 * * * *", "0 0 */1 * * *", "0 0 *,3 * * *"]) {
      expect(scheduleCron(schedule, "America/Chicago")?.onDstOverlap, schedule).toBe("both");
    }
  });

  test("a restricted hour field runs once, in the first pass", () => {
    for (const schedule of ["0 30 1 * * *", "0 0 */2 * * *", "0 0 1-3 * * *"]) {
      expect(scheduleCron(schedule, "America/Chicago")?.onDstOverlap, schedule).toBe("earlier");
    }
  });

  test("schedule text or a zone the parser rejects has no cron", () => {
    expect(scheduleCron("0 0 24 * * *", "UTC")).toBeUndefined();
    expect(scheduleCron("0 0 0 * * *", "Not/AZone")).toBeUndefined();
  });
});
