import { compareRestart } from "../graph/relaunch/reference.mjs";
import assert from "node:assert/strict";
import { Cause, Effect, Exit } from "effect";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { runServiceStopSchedule } from "../../../container-runtime/src/service-stop-schedule.ts";
import { stopContainer, stopDeadlineSeconds } from "../../../container-runtime/src/stop-container.ts";
import { stopGraceFromInspectBody } from "../../../container-runtime/src/podman/inspect-stop.ts";

function node(service, dependencies = [], options = {}) {
  const containerId = Buffer.from(service).toString("hex").padEnd(64, "0");
  const expected = { app: "demo", root: "/PRIVATE", provider: "docker", service, containerId };
  const inspect = (State, status) => ({
    status: status ?? 200, body: JSON.stringify({
      Id: containerId, State, Config: {
        StopTimeout: options.timeout, Env: ["PRIVATE"],
        Labels: { "dev.lando.app": "demo", "dev.lando.service": service,
          "dev.lando.app-root": "/PRIVATE", "dev.lando.provider": "docker" },
      },
    }),
  });
  return {
    expected, dependencies, before: inspect({ Running: true }, options.before),
    stop: options.stop ?? 204, after: inspect(options.state ?? { Status: "exited" }, options.after),
    interrupt: options.interrupt,
  };
}

function native(stops, code = 0) {
  const result = Bun.spawnSync([process.argv[2]], {
    env: {}, stdin: Buffer.from(JSON.stringify({ stops })), timeout: 5000,
  });
  assert.equal(result.exitCode, code);
  assert.equal(result.stderr.length, 0);
  assert(!result.stdout.includes("PRIVATE"));
  if (code) return assert.equal(result.stdout.length, 0);
  return JSON.parse(result.stdout.toString());
}

const facts = {
  "container-absent": "Absent", "not-exited": "NotExited",
  "state-unavailable": "Unavailable", "inspect-failed": "InspectFailed",
};
const actions = { absent: "Absent", stopped: "Stopped", "already-stopped": "AlreadyStopped" };
let cases = 0, requests = 0;
async function compare(stops) {
  const byName = new Map(stops.map(n => [n.expected.service, n]));
  const services = Object.fromEntries(stops.map(n => [
    n.expected.service, makeServicePlanFixture({
      name: n.expected.service, dependsOn: n.dependencies.map(service =>
        ({ service, condition: "service_started", required: false })),
    }),
  ]));
  const plan = makeExecutableAppPlanFixture({ services });
  const trace = [];
  const ctx = { providerId: "docker", env: {}, remediation: "synthetic" };
  const exit = await Effect.runPromiseExit(runServiceStopSchedule(plan, {
    concurrency: 1,
    stop: ({ name }) => {
      const n = byName.get(name);
      const { containerId } = n.expected;
      const deadline = stopDeadlineSeconds(stopGraceFromInspectBody(n.before.body)) ?? null;
      let posted = false;
      const api = { request: ({ method, path }) => Effect.suspend(() => {
        const phase = method === "POST" ? "Stop" : posted ? "After" : "Before";
        assert.equal(method, phase === "Stop" ? "POST" : "GET");
        assert.equal(path, `/containers/${containerId}/${phase === "Stop" ? "stop" : "json"}`);
        trace.push({ service: name, phase, deadline: phase === "Stop" ? deadline : phase === "After" ? 5 : null });
        if (phase === n.interrupt) return Effect.interrupt;
        if (phase === "Stop") {
          posted = true;
          return Effect.succeed({ status: n.stop, body: "", headers: {} });
        }
        return Effect.succeed({ ...(posted ? n.after : n.before), headers: {} });
      }) };
      return stopContainer({ appId: "demo", service: name, providerId: "docker", containerId }, { api, ctx });
    },
  }));
  const report = native(stops);
  assert.deepEqual(report.requests, trace);
  requests += trace.length;
  if (Exit.isFailure(exit)) {
    assert(Cause.hasInterruptsOnly(exit.cause));
    assert.deepEqual(report.results.filter(r => r.action === "Interrupted").map(r => r.service), [trace.at(-1).service]);
  } else {
    assert.deepEqual(report.results, exit.value.map(outcome => {
      const service = outcome.service.name;
      if (outcome._tag === "NotAttempted")
        return { service, action: "NotAttempted", stopStatus: null, observation: "Unobserved", by: outcome.by };
      const value = outcome._tag === "Failed" ? outcome.error.details : outcome.value;
      const obs = value.shutdownObservations[0];
      const stopStatus = trace.some(r => r.service === service && r.phase === "Stop") ? byName.get(service).stop : null;
      return { service, stopStatus, action: outcome._tag === "Failed" ? "Failed" : actions[value.action],
        observation: obs.status === "exited" ? "Exited" : facts[obs.reason], by: [] };
    }));
  }
  cases++;
  return report;
}

const bad = { stop: 500, state: { Running: true } };
for (const stop of [204, 304, 404, 500]) {
  for (const state of [{}, { Status: "" }, { Status: "created" }, { Status: "dead" }, { Status: "stopped" },
    { Status: "exited", Running: true }, { Status: "exited", OOMKilled: true }]) {
    await compare([node("db"), node("web", ["db"], { stop, state })]);
  }
  for (const after of [404, 503]) await compare([node("web", [], { stop, after })]);
}
for (const timeout of [-1, 0, 3, 2147453, 2147454, "30"]) await compare([node("web", [], { timeout })]);
await compare([node("db", [], { before: 404 })]);
await compare([node("db"), node("api", ["db"], bad), node("web", ["db"], bad), node("worker")]);
await compare([node("db"), node("api", ["db"]), node("web", ["api"], bad), node("worker")]);
assert((await compare([node("db", ["api"]), node("api", ["db"], bad), node("web")])).cyclic);
for (const interrupt of ["Before", "Stop", "After"]) {
  const report = await compare([node("db"), node("api", ["db"], { interrupt }), node("web", ["api"])]);
  assert.deepEqual(report.results.map(r => r.action), ["Stopped", "Interrupted"]);
  assert.equal(report.results[1].stopStatus, interrupt === "After" ? 204 : null);
}
console.log("PASS", cases, "stop schedules,", requests, "ordered synthetic requests");

// Local admission controls, deliberately separate from scheduler comparisons.
for (const graph of [[], [node("api", ["db"])], [node("db"), node("db")],
  [node("db", ["db"])], [node("db"), node("api", ["db", "db"])],
  [node("api", [], { stop: 999 })], [node("a-b")], [node("2")]]) native(graph, 5);
for (const key of ["root", "provider", "app", "containerId"]) {
  const api = node("api");
  api.expected[key] = key === "containerId" ? node("db").expected.containerId : "/other";
  native([api, node("db")], 5);
}
for (const phase of ["before", "after"]) {
  for (const body of ["{}", "{", node("other").before.body, node("api", [], { state: { Status: null, Running: true } }).after.body]) {
    const api = node("api", ["db"]);
    api[phase].body = body;
    const report = native([node("db"), api]);
    assert.equal(report.requests.length, phase === "before" ? 1 : 3);
    assert.deepEqual(report.results, [{ service: "api", action: "Refused", observation: "Unobserved",
      stopStatus: phase === "before" ? null : 204, by: [] }]);
  }
}
assert.equal(native([node("api", [], { before: 503 })]).results[0].action, "Refused");
console.log("PASS 12 invalid graphs and 9 refused inspections");
await compareRestart(node, compare);
