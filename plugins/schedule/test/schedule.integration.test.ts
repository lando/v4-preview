import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { restartWith, withApp } from "./schedule-live-app.ts";
import {
  expectCancelEndsNestedChild,
  expectManualRunResults,
  expectMinutelyFiresWhenListed,
  expectMissingRecordIsNoHistory,
  expectSidecarLog,
  expectSidecarsInInfo,
  expectStopAndStart,
  expectTimerIdentities,
  expectVerbatimRun,
  expectZonedDueTime,
} from "./schedule-live-checks.ts";
import { type ScheduleMode, landofile, phpLandofile, sidecarNames } from "./schedule-live-landofiles.ts";
import {
  IMAGES,
  cells,
  execIn,
  expectSuccess,
  infoFor,
  listJobs,
  processesIn,
  reserveLoopbackPort,
  runCli,
  waitForFile,
  waitForText,
} from "./schedule-live-support.ts";

for (const cell of cells) {
  const skip = cell.available ? "" : ` (SKIP: ${cell.missing} is not set)`;
  for (const image of IMAGES) {
    test.skipIf(!cell.available)(
      `scheduled jobs run as written, report their runs, and survive edits and stops on ${cell.label} (${image})${skip}`,
      () =>
        withApp(cell, image, async (app) => {
          const { root, at } = app;
          const port = reserveLoopbackPort();
          const sidecars = sidecarNames(image);
          const write = (mode: ScheduleMode) => landofile({ appName: app.name, image, port, mode });
          await writeFile(join(root, ".lando.yml"), write("full"));
          expectSuccess(await runCli(cell, root, ["start", "--format=json"], 600_000), `lando start ${at}`);

          await expectTimerIdentities(app, image);
          const firstMinute = await expectZonedDueTime(app);
          await expectVerbatimRun(app);

          const marker = `vendor-${crypto.randomUUID()}`;
          expectSuccess(
            await runCli(cell, root, [
              "exec",
              "--user",
              "root",
              "web",
              "--",
              "sh",
              "-c",
              `mkdir -p /app/vendor && printf '%s' '${marker}' > /app/vendor/marker`,
            ]),
            "writing the parent vendor marker",
          );
          expect(
            await waitForText(join(root, "vendor-seen.txt"), 120_000, "the vendor marker job"),
            "the sidecar must see the parent's shadowed /app/vendor contents",
          ).toBe(marker);

          await expectSidecarsInInfo(app, { image, port, sidecars });
          await waitForFile(join(root, "slow-second.txt"), 90_000, "the second run of the slow job");
          expect(
            await Bun.file(join(root, "overlapped.txt")).exists(),
            "a run must not start while the previous run of the same job is going",
          ).toBe(false);
          await expectSidecarLog(app);
          await expectManualRunResults(app);
          await expectMissingRecordIsNoHistory(app);
          await expectCancelEndsNestedChild(app);

          const observed = await listJobs(cell, root, `after manual runs ${at}`);
          expect(observed.get("tick"), "a running sidecar reports its applied schedule").toMatchObject({
            applied: "current",
            scheduler: { state: "running" },
          });
          expect(
            observed.get("slow")?.skipped?.count ?? 0,
            "timed runs of the slow job that came due while it ran are counted as skipped",
          ).toBeGreaterThan(0);
          await expectMinutelyFiresWhenListed(app, firstMinute);

          await restartWith(app, write("edited"), "after editing a job");
          await waitForFile(join(root, "restarted.txt"), 90_000, "the edited job to run");
          // The job table is the scheduler's argv, so read every process's argv in the sidecar.
          const table = await execIn(
            cell,
            root,
            "web-schedule",
            "for f in /proc/[0-9]*/cmdline; do tr '\\000' ' ' < \"$f\"; echo; done",
          );
          expect(table, "the restarted scheduler runs the edited job").toContain("restarted.txt");
          expect(table, "the edited job replaces the previous tick command").not.toContain("scheduled.txt");

          await expectStopAndStart(app, sidecars);

          await restartWith(app, write("none"), "after removing schedule:");
          expect(
            (await infoFor(cell, root))
              .map((service) => service.service)
              .filter((service) => service.includes("-schedule")),
            "removing schedule: removes every sidecar service",
          ).toEqual([]);
        }),
      1_200_000,
    );
  }

  test.skipIf(!cell.available)(
    `a built PHP service's scheduler reaps under init and a schedule edit reruns no build step on ${cell.label}${skip}`,
    () =>
      withApp(cell, "php:8.3", async (app) => {
        const { root, at } = app;
        await writeFile(join(root, ".lando.yml"), phpLandofile({ appName: app.name, edited: false }));
        expectSuccess(await runCli(cell, root, ["start"], 900_000), `lando start ${at}`);
        const stamps = async () => [
          await execIn(cell, root, "app", "cat /opt/build-stamp"),
          await execIn(cell, root, "app-schedule", "cat /opt/build-stamp"),
          await readFile(join(root, "build-app.log"), "utf8"),
        ];
        const built = await stamps();
        expect(built[2], "the app build step ran once").toBe("app-step\n");

        // Each run leaves a background sleep behind; the scheduler, a subreaper under init, reaps it.
        let reparented = false;
        let reaped = false;
        for (let sample = 0; sample < 10 && !(reparented && reaped); sample++) {
          const processes = await processesIn(cell, root, "app-schedule");
          const scheduler = processes.find((entry) => entry.comm === "lando-scheduler");
          expect(scheduler?.pid, "the scheduler runs under the init, not as PID 1").toBeGreaterThan(1);
          reparented ||= processes.some((entry) => entry.comm === "sleep" && entry.ppid === scheduler?.pid);
          reaped ||= processes.every((entry) => entry.state !== "Z");
          await Bun.sleep(1_000);
        }
        expect(reparented, "orphaned job processes are reparented to the scheduler").toBe(true);
        expect(reaped, "the scheduler leaves no zombie behind").toBe(true);

        await restartWith(app, phpLandofile({ appName: app.name, edited: true }), "after a schedule edit");
        await waitForFile(join(root, "edited.txt"), 90_000, "the edited job to run");
        expect(await stamps(), "a schedule edit reruns no build step of the parent or the sidecar").toEqual(
          built,
        );
      }),
    1_200_000,
  );
}
