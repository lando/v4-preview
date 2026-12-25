import { expect } from "bun:test";
import { join } from "node:path";
import { DateTime } from "effect";

import { nextRunAt } from "../src/next-run.ts";
import { type LiveApp, waitForJob } from "./schedule-live-app.ts";
import { SCHEDULE_ZONE, VERBATIM_TEXT, ZONED_EVERY } from "./schedule-live-landofiles.ts";
import {
  DEBIAN_IMAGE,
  LogsEnvelope,
  StopEnvelope,
  decodeLastLine,
  decodeRunFrames,
  execIn,
  expectSuccess,
  infoFor,
  listJobs,
  runCli,
  schedulerRecord,
  startCli,
  waitForText,
} from "./schedule-live-support.ts";

// ============================================================================
// One live app and the checks the schedule suite runs against it, in order.
// ============================================================================

const CANCEL_BUDGET_MS = 7_000;

/** Timed and manual runs of each job get the same identity. */
export const expectTimerIdentities = async (app: LiveApp, image: string) => {
  const { cell, root, at } = app;
  const timerIdentity = async (job: string, prefix: string) =>
    (
      await Promise.all(
        ["uid", "gid", "home", "pwd"].map((field) =>
          waitForText(join(root, `${prefix}-${field}.txt`), 90_000, `the ${job} job ${field}`),
        ),
      )
    ).map((value) => value.trim());
  const runIdentity = async (job: string) => {
    const run = expectSuccess(
      await runCli(cell, root, ["schedule:run", job, "--format=json"]),
      `lando schedule:run ${job} ${at}`,
    );
    const frames = decodeRunFrames(run.stdout, `schedule:run ${job}`);
    expect(frames.envelope.ok, `schedule:run ${job} must succeed`).toBe(true);
    return frames.stdout.trim().split("\n");
  };

  const inherited = await timerIdentity("tick", "scheduled");
  expect(inherited[0], "the no-user job must run as the parent uid").toBe("1001");
  expect(await runIdentity("tick"), "a manual run gets the timer's identity").toEqual(inherited);
  const other = await timerIdentity("second", "other");
  expect(other[0], "the user: 1002 job must run as 1002").toBe("1002");
  expect(await runIdentity("second"), "a manual 1002 run gets the timer's identity").toEqual(other);
  if (image === DEBIAN_IMAGE) {
    const nobody = await timerIdentity("named", "nobody");
    expect(nobody.slice(0, 2), "a named user runs as nobody:nogroup").toEqual(["65534", "65534"]);
    expect(await runIdentity("named"), "a manual nobody run gets the timer's identity").toEqual(nobody);
  }
};

/**
 * The scheduler times jobs in the service's TZ with zone data it carries,
 * which the alpine image lacks, and its due time is the host's projection.
 * Returns the minutely job's listed due time.
 */
export const expectZonedDueTime = async (app: LiveApp) => {
  const { cell, root, at } = app;
  const record = await schedulerRecord(cell, root, "web-schedule");
  const now = DateTime.nowUnsafe();
  const instant = (value: DateTime.Utc | undefined) =>
    value === undefined ? Number.NaN : DateTime.toEpochMillis(value);
  const projected = instant(nextRunAt(ZONED_EVERY, now, SCHEDULE_ZONE));
  expect(
    Date.parse(record.jobs.zoned?.nextRun ?? ""),
    "the scheduler's due time matches the host projection",
  ).toBe(projected);
  expect(projected, "03:00 in the service zone is not 03:00 UTC").not.toBe(
    instant(nextRunAt(ZONED_EVERY, now, "UTC")),
  );
  const firstMinute = (await listJobs(cell, root, `for minutely ${at}`)).get("minutely")?.nextRun;
  expect(firstMinute, "a running scheduler lists the minutely job's due time").toBeDefined();
  return firstMinute ?? "";
};

/** The minutely job fires at the due time the list showed, a whole number of minutes later. */
export const expectMinutelyFiresWhenListed = async (app: LiveApp, firstMinute: string) => {
  const fired = await waitForJob(app, "minutely", (job) => job.lastRun !== undefined, 90_000);
  const late = (Date.parse(fired.lastRun?.startedAt ?? "") - Date.parse(firstMinute)) % 60_000;
  expect(late, `minutely fired at ${fired.lastRun?.startedAt}, listed ${firstMinute}`).toBeGreaterThanOrEqual(
    0,
  );
  expect(late, "the minutely job fires on its listed due time").toBeLessThan(2_000);
};

/** A `run` reaches `sh -c` exactly as the Landofile spells it. */
export const expectVerbatimRun = async (app: LiveApp) => {
  const verbatim = (await waitForText(join(app.root, "verbatim.txt"), 90_000, "the verbatim job")).split(
    "\n",
  );
  const [home, pid, envHome] = (verbatim[0] ?? "").split("|");
  expect(home, "$HOME expands in the job, to the job's own HOME").toBe(envHome);
  expect(pid, "$$ reaches the shell, which expands it to its pid").toMatch(/^\d+$/u);
  expect(verbatim[1], "quotes, a backslash, and non-ASCII text reach the shell unchanged").toBe(
    VERBATIM_TEXT,
  );
};

/** Each sidecar is listed, publishes nothing, keeps its user, and runs the parent's image unbuilt. */
export const expectSidecarsInInfo = async (
  app: LiveApp,
  input: { readonly image: string; readonly port: number; readonly sidecars: ReadonlyArray<string> },
) => {
  const { cell, root } = app;
  const { image, port, sidecars } = input;
  const services = await infoFor(cell, root);
  const byName = new Map(services.map((service) => [service.service, service]));
  expect(
    (byName.get("web")?.connections ?? [])
      .filter((connection) => connection.scope === "host")
      .map((connection) => connection.port),
    "the parent must publish the authored loopback port",
  ).toContain(port);
  expect(
    services
      .map((service) => service.service)
      .filter((service) => service.includes("-schedule"))
      .sort(),
    "lando info must list exactly the expected sidecars",
  ).toEqual([...sidecars].sort());
  for (const sidecar of sidecars) {
    const listed = byName.get(sidecar);
    expect(
      (listed?.connections ?? []).filter((connection) => connection.scope === "host"),
      `${sidecar} must not publish a host endpoint`,
    ).toEqual([]);
    expect(listed?.artifact, `${sidecar} runs the parent's image without a build`).toMatchObject({
      kind: "ref",
      ref: image,
    });
  }
  expect(byName.get("web-schedule")?.user, "the first group keeps the parent user").toBe("1001");
  expect(byName.get("web-schedule-1002")?.user, "the 1002 group keeps its user").toBe("1002");
};

/** The sidecar log carries job output unchanged and the scheduler's own lines. */
export const expectSidecarLog = async (app: LiveApp) => {
  const { cell, root, at } = app;
  const logged = decodeLastLine(
    LogsEnvelope,
    expectSuccess(
      await runCli(cell, root, ["logs", "--service", "web-schedule", "--format=json"]),
      `lando logs --service web-schedule ${at}`,
    ).stdout,
    "lando logs",
  ).envelope.result.lines;
  for (const [stream, line] of [
    ["stdout", "chatty-out"],
    ["stderr", "chatty-err"],
  ] as const) {
    expect(
      logged.some((entry) => entry.stream === stream && entry.line === line),
      `the sidecar log carries job ${stream} as the job wrote it`,
    ).toBe(true);
  }
  expect(
    logged.some(
      (entry) => entry.stream === "stderr" && entry.line.startsWith("lando: started scheduled job chatty "),
    ),
    "the scheduler logs each start on stderr",
  ).toBe(true);
};

/** Manual runs stream their output, keep the job's exit code, and become the job's last run. */
export const expectManualRunResults = async (app: LiveApp) => {
  const { cell, root, at } = app;
  const yearly = decodeRunFrames(
    expectSuccess(
      await runCli(cell, root, ["schedule:run", "yearly", "--format=json"]),
      "lando schedule:run yearly",
    ).stdout,
    "schedule:run yearly",
  );
  expect(yearly.envelope.result, "the yearly result names its parent and exit").toMatchObject({
    service: "web",
    exitCode: 0,
  });
  expect(yearly.stdout, "the yearly job's stdout streams as frames").toContain("yearly-ran");

  const failing = await runCli(cell, root, ["schedule:run", "failing", "--format=json"]);
  expect(failing.exitCode, `failing job should exit 3\n${failing.stdout}\n${failing.stderr}`).toBe(3);
  const failingRun = decodeRunFrames(failing.stdout, "schedule:run failing");
  expect(failingRun.envelope.error?.exitCode, "the error envelope keeps the job exit code").toBe(3);
  expect(failingRun.stdout, "the failed job's stdout streams as frames").toContain("failing-stdout");
  const afterFailing = (await listJobs(cell, root, `after a failed run ${at}`)).get("failing");
  expect(afterFailing?.lastRun, "a manual run's result is the job's last run").toMatchObject({
    trigger: "manual",
    outcome: "failed",
    exitCode: 3,
  });
  expect(afterFailing?.lastRun?.output?.stdout, "the last run keeps its output").toContain("failing-stdout");
};

/** A sidecar whose record file is gone lists no history and no error. */
export const expectMissingRecordIsNoHistory = async (app: LiveApp) => {
  const { cell, root, at } = app;
  expectSuccess(await runCli(cell, root, ["schedule:run", "idle"]), "lando schedule:run idle");
  expect(
    (await listJobs(cell, root, `after the idle run ${at}`)).get("idle")?.lastRun,
    "the idle run is recorded before its record is removed",
  ).toMatchObject({ outcome: "succeeded" });
  await execIn(cell, root, "web-schedule-1003", "rm /tmp/lando-schedule-*/status.json");
  const unrecorded = (await listJobs(cell, root, `without a record ${at}`)).get("idle");
  expect(unrecorded?.scheduler, "a missing record is no history, not an error").toEqual({
    state: "running",
  });
  expect(unrecorded, "a missing record lists no last run").not.toHaveProperty("lastRun");
};

/** Ctrl+C on a manual run ends the job's whole process tree and records the run as ended early. */
export const expectCancelEndsNestedChild = async (app: LiveApp) => {
  const { cell, root, at } = app;
  const cancelled = startCli(cell, root, ["schedule:run", "cancel", "--format=json"]);
  const nested = (await waitForText(join(root, "cancel-pid.txt"), 60_000, "the cancel job's pid")).trim();
  const interruptedAt = performance.now();
  cancelled.kill("SIGINT");
  let alive = true;
  while (alive && performance.now() - interruptedAt < CANCEL_BUDGET_MS) {
    const probe = await execIn(
      cell,
      root,
      "web-schedule",
      `if kill -0 ${nested} 2>/dev/null; then echo alive; else echo gone; fi`,
    );
    alive = probe.trim() !== "gone";
  }
  expect(alive, `Ctrl+C ends the job's nested child within ${CANCEL_BUDGET_MS} ms`).toBe(false);
  expect(await cancelled.exited, "the interrupted CLI exits on the signal").not.toBe(0);
  expect(["signalled", "interrupted"], "an interrupted manual run is recorded as ended early").toContain(
    (await listJobs(cell, root, `after a cancel ${at}`)).get("cancel")?.lastRun?.outcome ?? "",
  );
};

/** Every sidecar exits 0 on stop; history and the run a stop ended survive the next start. */
export const expectStopAndStart = async (app: LiveApp, sidecars: ReadonlyArray<string>) => {
  const { cell, root, at } = app;
  await runCli(cell, root, ["schedule:run", "failing", "--format=json"]);
  await waitForJob(app, "long", (job) => (job.running ?? []).length > 0, 30_000);
  const stopped = decodeLastLine(
    StopEnvelope,
    expectSuccess(await runCli(cell, root, ["stop", "--format=json"], 180_000), `lando stop ${at}`).stdout,
    "lando stop",
  ).result.shutdownObservations;
  expect(
    sidecars.map((sidecar) => stopped.find((entry) => entry.service === sidecar)?.exitCode ?? "unobserved"),
    "every sidecar exits on the stop signal instead of being killed after the grace period",
  ).toEqual(sidecars.map(() => 0));
  expect(
    (await listJobs(cell, root, `while stopped ${at}`)).get("failing"),
    "a stopped scheduler's history stays readable",
  ).toMatchObject({
    scheduler: { state: "exited", exitCode: 0 },
    lastRun: { trigger: "manual", outcome: "failed", exitCode: 3 },
  });
  expectSuccess(await runCli(cell, root, ["start"], 600_000), `lando start after a stop ${at}`);
  const restarted = await listJobs(cell, root, `after a start ${at}`);
  expect(restarted.get("failing"), "run state survives a stop and start").toMatchObject({
    scheduler: { state: "running" },
    lastRun: { trigger: "manual", outcome: "failed", exitCode: 3 },
  });
  expect(
    ["signalled", "interrupted"],
    "the timed run in progress at stop is recorded as ended early",
  ).toContain(restarted.get("long")?.lastRun?.outcome ?? "");
};
