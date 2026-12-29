import assert from "node:assert/strict";
import { Cause, Effect, Exit } from "effect";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { runServiceStartSchedule } from "../../../../container-runtime/src/service-start-schedule.ts";

function project(input, code = 0) {
  const result = Bun.spawnSync([process.argv[2]], {
    env: {}, stdin: Buffer.from(JSON.stringify(input)), timeout: 5000,
  });
  assert.equal(result.exitCode, code);
  assert.equal(result.stderr.length, 0);
  assert(!result.stdout.includes("PRIVATE"));
  if (code) return assert.equal(result.stdout.length, 0);
  return JSON.parse(result.stdout.toString());
}

function observation(node, StartedAt, exitCode) {
  const doc = JSON.parse(node.before.body);
  doc.State = exitCode === undefined ? { Status: "running", Running: true, StartedAt }
    : { Status: "exited", Running: false, ExitCode: exitCode, StartedAt };
  return JSON.stringify(doc);
}

function fixture(node, condition = "Completed", required = true, code = 0, web = true) {
  const stops = [node("db"), ...(web ? [node("web", ["db"])] : [])];
  const receipts = stops.map((n, i) => {
    const previous = "PRIVATE-old-" + i, next = "PRIVATE-new-" + i;
    n.before.body = observation(n, previous);
    n.after.body = observation(n, previous, 0);
    return { previous, next, acknowledged: true, inspection: observation(n, next) };
  });
  return { stops, receipts, condition, required,
    completion: condition === "Completed" ? observation(stops[0], receipts[0].next, code) : undefined };
}

// The callbacks model admission and acknowledgement, not an engine HTTP start.
async function start(input, report) {
  const { condition, required, interrupt } = input;
  const services = { db: makeServicePlanFixture({ name: "db" }) };
  if (input.stops.length === 2) {
    services.web = makeServicePlanFixture({ name: "web", dependsOn: [{ service: "db", required,
      condition: condition === "Started" ? "service_started" : "service_completed_successfully" }] });
  }
  const steps = [], confirmed = [];
  const step = name => Effect.suspend(() => {
    steps.push(name);
    return interrupt === name ? Effect.interrupt : Effect.void;
  });
  const exit = await Effect.runPromiseExit(runServiceStartSchedule(makeExecutableAppPlanFixture({ services }), {
    startService: (service, admit) => Effect.gen(function* () {
      if ((yield* admit)._tag === "Blocked") return { changed: false, gateBlocked: true };
      const name = service.name === "db" ? "Db" : "Web";
      yield* step("Start" + name);
      yield* step("Verify" + name);
      confirmed.push(service.name);
      return { changed: true };
    }),
    waitForExit: service => Effect.gen(function* () {
      assert.equal(service.name, "db");
      yield* step("Exit");
      return { dependencyExit: { status: "exited", containerId: input.stops[0].expected.containerId,
        exitCode: JSON.parse(input.completion).State.ExitCode } };
    }),
    execHealthcheck: () => Effect.die("unexpected health check"),
  }));
  assert.deepEqual(report.steps, steps);
  assert.deepEqual(report.confirmed, confirmed);
  assert.equal(report.completionCode, steps.includes("Exit") && interrupt !== "Exit"
    ? JSON.parse(input.completion).State.ExitCode : null);
  assert.equal(report.pending, !interrupt || interrupt === "Exit" ? null : interrupt.endsWith("Db") ? "Db" : "Web");
  if (interrupt) {
    assert(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.equal(report.outcome, "StartInterrupted");
  } else {
    assert(Exit.isSuccess(exit));
    assert.equal(exit.value._tag, "Settled");
    assert.equal(report.outcome, exit.value.blocked.length ? "DependencyBlocked" : "ScheduleSettled");
  }
}

// Compare the sealed adapter against the stop and start traces already
// verified above. No responses, commands or operation choices go to stdin.
function checkIncremental(report) {
  const child = Bun.spawnSync([process.argv[3]], { env: {}, stdin: "ignore", timeout: 5000 });
  assert.equal(child.exitCode, 0);
  assert.equal(child.stderr.length, 0);
  const events = JSON.parse(child.stdout.toString());
  const names = ["db", "web"];
  const stop = report.stop.requests.map(r => [names.indexOf(r.service), r.phase]);
  const start = report.steps.map(step => [step.endsWith("Db") ? 0 : 1, step.replace(/Db$|Web$/, "")]);
  assert.deepEqual(events.map(e => [e.index, e.operation]), [...stop, ...start]);
  let stopped = 0, started = 0;
  for (const { operation, progress } of events) {
    if (operation === "After") stopped++;
    if (operation === "Verify") started++;
    const write = operation === "Stop" || operation === "Start";
    assert.equal(progress.acknowledged, write);
    assert.equal(progress.pending, write ? operation : null);
    assert.equal(progress.stopped, stopped);
    assert.equal(progress.started, started);
    assert.equal(progress.stage, started === 2 ? "Settled" : "Ready");
  }
  console.log("PASS", events.length, "incremental callbacks and receipt transitions");
}

export async function compareRestart(node, stopOracle) {
  let schedules = 0, requests = 0, callbacks = 0, controls = 0;
  async function compare(input, barrier) {
    const stop = await stopOracle(input.stops);
    const report = project(input);
    assert.deepEqual(report.stop, stop);
    if (barrier) {
      assert.equal(report.outcome, barrier);
      assert.deepEqual(report.steps, []);
      assert.deepEqual(report.confirmed, []);
    } else await start(input, report);
    if (input.condition === "Started" && input.required && input.stops.length === 2) checkIncremental(report);
    schedules++;
    requests += stop.requests.length;
    callbacks += report.steps.length;
  }
  await compare(fixture(node, "Started", true, 0, false));
  for (const required of [true, false]) {
    await compare(fixture(node, "Started", required));
    for (const code of [0, 7, 255]) await compare(fixture(node, "Completed", required, code));
  }
  for (const interrupt of ["StartDb", "VerifyDb", "Exit", "StartWeb", "VerifyWeb"]) {
    await compare({ ...fixture(node), interrupt });
  }
  for (const interrupt of ["Before", "Stop", "After"]) {
    const input = fixture(node);
    input.stops[0].interrupt = interrupt;
    await compare(input, "StopInterrupted");
  }
  for (const stop of [204, 304, 404, 500]) {
    const input = fixture(node);
    input.stops[1].stop = stop;
    input.stops[1].after.body = input.stops[1].before.body;
    await compare(input, stop === 500 ? "StopFailed" : "ExitUnproven");
  }
  for (const stop of [304, 500]) {
    const input = fixture(node);
    input.stops[1].stop = stop;
    await compare(input);
  }

  function control(change, outcome, confirmed = []) {
    const input = fixture(node);
    change(input);
    const result = project(input);
    assert.equal(result.outcome, outcome);
    assert.equal(result.pending, outcome === "StartUnconfirmed" ? (confirmed.length ? "Web" : "Db") : null);
    assert.deepEqual(result.confirmed, confirmed);
    assert.equal(result.steps.includes("StartWeb"), confirmed.length === 1 && outcome === "StartUnconfirmed");
    controls++;
  }
  control(x => x.stops[0].after.body = "{}", "StopRefused");
  control(x => x.receipts[0].previous = "other", "RetentionUnproven");
  control(x => x.receipts[1].previous = "other", "RetentionUnproven");
  control(x => x.receipts[0].next = x.receipts[0].previous, "StartUnconfirmed");
  control(x => x.receipts[0].acknowledged = false, "StartUnconfirmed");
  control(x => x.receipts[1].acknowledged = false, "StartUnconfirmed", ["db"]);
  control(x => x.receipts[1].inspection = x.receipts[0].inspection, "StartUnconfirmed", ["db"]);
  control(x => x.completion = x.stops[0].after.body, "GateUnproven", ["db"]);
  control(x => x.completion = undefined, "GateUnproven", ["db"]);
  control(x => x.completion = x.receipts[0].inspection, "GateUnproven", ["db"]);
  control(x => x.completion = observation(x.stops[0], x.receipts[0].next, 256), "GateUnproven", ["db"]);
  control(x => { x.required = false; delete x.completion; }, "GateUnproven", ["db"]);
  control(x => { x.required = false; x.completion = x.stops[0].after.body; }, "GateUnproven", ["db"]);
  control(x => {
    x.completion = observation(x.stops[0], x.receipts[0].next, 7);
    x.interrupt = "StartWeb";
  }, "DependencyBlocked", ["db"]);
  function withFlag(body, flag) {
    const doc = JSON.parse(body);
    doc.State[flag] = true;
    return JSON.stringify(doc);
  }
  for (const flag of ["Paused", "Restarting", "Dead", "RemovalInProgress"]) {
    control(x => x.receipts[0].inspection = withFlag(x.receipts[0].inspection, flag), "StartUnconfirmed");
    control(x => x.completion = withFlag(x.completion, flag), "GateUnproven", ["db"]);
  }
  control(x => {
    const doc = JSON.parse(x.receipts[1].inspection);
    doc.Config.Labels["dev.lando.parked"] = "true";
    x.receipts[1].inspection = JSON.stringify(doc);
  }, "StartUnconfirmed", ["db"]);
  control(x => {
    x.receipts[0].inspection = JSON.stringify({ ...JSON.parse(x.receipts[0].inspection), RestartCount: 1 });
    x.completion = JSON.stringify({ ...JSON.parse(x.completion), RestartCount: 2 });
  }, "GateUnproven", ["db"]);
  for (const RestartCount of [-1, "1", null, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    control(x => {
      x.completion = JSON.stringify({ ...JSON.parse(x.completion), RestartCount });
    }, "GateUnproven", ["db"]);
  }
  const bad = fixture(node);
  bad.stops.reverse();
  project(bad, 6);
  console.log("PASS", schedules, "restart traces,", requests, "stop requests,", callbacks,
    "start callback steps,", controls, "evidence controls and 1 rejected selection");
}
