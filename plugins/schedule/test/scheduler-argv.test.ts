import { describe, expect, test } from "bun:test";
import { sha256Hex } from "@lando/sdk/digest";

import {
  parseScheduleServeArgv,
  scheduleRunArgv,
  scheduleServeArgv,
  scheduleStateOwner,
  scheduleStatePath,
} from "../src/scheduler-argv.ts";

const SCHEDULER = "/run/lando/helper/engines/lando-scheduler";

const served = {
  state: "/tmp/lando-schedule-0123456789abcdef",
  zone: "America/Chicago",
  jobs: [
    { name: "tick", schedule: "0 */5 * * * *", run: "echo 'tick' && date", overlap: "skip" as const },
    { name: "argv", schedule: "0 0 3 * * *", run: ["php", "cron.php", ""], overlap: "allow" as const },
  ],
};

describe("scheduler argv", () => {
  test("the state directory is /tmp plus 16 hex of the app root, sidecar, and owner digest", () => {
    expect(scheduleStatePath("/srv/app", "web-schedule", "default")).toBe(
      `/tmp/lando-schedule-${sha256Hex("/srv/app\0web-schedule\0default").slice(0, 16)}`,
    );
  });

  test("a changed process owner gets a fresh state path and the pre-upgrade path stays untouched", () => {
    const oldPath = `/tmp/lando-schedule-${sha256Hex("/srv/app\0web-schedule").slice(0, 16)}`;
    const projectUser = scheduleStatePath("/srv/app", "web-schedule", "default");
    const root = scheduleStatePath("/srv/app", "web-schedule", "root");
    expect(projectUser).not.toBe(oldPath);
    expect(root).not.toBe(projectUser);
    expect(scheduleStateOwner(undefined, undefined)).toBe("default");
    expect(scheduleStateOwner(undefined, "www-data")).toBe("www-data");
    expect(scheduleStateOwner("root", "www-data")).toBe("root");
  });

  test("an applied serve argv reads back as the table it was built from", () => {
    const argv = scheduleServeArgv(served);
    expect(argv.slice(0, 6)).toEqual([
      SCHEDULER,
      "schedule-serve",
      "--state",
      served.state,
      "--zone",
      served.zone,
    ]);
    expect(parseScheduleServeArgv([...argv])).toEqual(served);
  });

  test.each([
    ["an older Lando's scheduler argv", ["/usr/local/bin/supercronic", "/usr/local/etc/supercronic/crontab"]],
    ["another role", [SCHEDULER, "schedule-run", "--state", "/tmp/x"]],
    ["no zone", [SCHEDULER, "schedule-serve", "--state", "/tmp/x"]],
    ["a flag without a value", [SCHEDULER, "schedule-serve", "--state", "/tmp/x", "--zone", "UTC", "--job"]],
    ["an unknown flag", [SCHEDULER, "schedule-serve", "--state", "/tmp/x", "--zone", "UTC", "--env", "A"]],
    [
      "a job with an unknown key",
      [
        SCHEDULER,
        "schedule-serve",
        "--state",
        "/tmp/x",
        "--zone",
        "UTC",
        "--job",
        '{"name":"a","schedule":"0 * * * * *","run":"true","overlap":"skip","env":{}}',
      ],
    ],
    ["a string entrypoint", "sh -c true"],
    ["no entrypoint", undefined],
  ] as const)("%s has no job table", (_label, argv) => {
    expect(parseScheduleServeArgv(argv)).toBeUndefined();
  });

  test("a manual run hands the client a string run as a shell script and a list run as argv", () => {
    const state = served.state;
    expect(scheduleRunArgv({ state, job: "tick", run: "echo 'tick' && date" })).toEqual([
      SCHEDULER,
      "schedule-run",
      "--state",
      state,
      "--job",
      "tick",
      "--",
      "sh",
      "-c",
      "echo 'tick' && date",
    ]);
    expect(scheduleRunArgv({ state, job: "argv", run: ["php", "cron.php"] }).slice(-3)).toEqual([
      "--",
      "php",
      "cron.php",
    ]);
  });
});
