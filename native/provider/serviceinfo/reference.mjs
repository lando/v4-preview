import assert from "node:assert/strict";
import { Schema } from "effect";
import { ServiceRunObservation } from "@lando/sdk/schema";
import { makeServicePlanFixture } from "@lando/sdk/test";
import { runObservationFromInspectState, restartCountFromInspect } from "../../../container-runtime/src/run-observation.ts";
import { serviceStateOf } from "../../../engine/src/operations/connection-state.ts";
import { projectServiceObservation } from "../../../engine/src/operations/info-probes.ts";
import { probeFields } from "../../../core/src/cli/commands/info-probes-render.ts";
import { restartFields } from "../../../core/src/cli/commands/info-restart-render.ts";

const base = {
  scheduler: "Native", healthcheck: "Unset", readiness: "Unset", source: "Unrecorded", target: "Service",
};
const command = { kind: "command", command: ["PRIVATE"], intervalSeconds: 2, timeoutSeconds: 1, retries: 3 };
const disabled = { kind: "none", intervalSeconds: 2, timeoutSeconds: 1, retries: 3 };
const capital = text => text[0].toUpperCase() + text.slice(1);
const expected = { containerId: "a".repeat(64), app: "demo", root: "/PRIVATE", service: "web", provider: "docker" };
function documentFor(State, RestartCount) {
  return {
    Id: expected.containerId, State, RestartCount,
    Config: {
      Env: ["KEY=PRIVATE"],
      Labels: {
        "dev.lando.app": expected.app, "dev.lando.app-root": expected.root,
        "dev.lando.service": expected.service, "dev.lando.provider": expected.provider,
        "dev.lando.parked": "true", other: "PRIVATE",
      },
    },
    Mounts: [{ Source: "/PRIVATE" }],
  };
}
const invoke = (policy, run) => submit({ policy, run });
const raw = (body, identity = expected, policy = base, completionIntent = false) =>
  submit({ policy, expected: identity, body, completionIntent });
function submit(input) {
  const child = Bun.spawnSync([process.argv[2]], {
    stdin: Buffer.from(JSON.stringify(input)), env: {}, timeout: 5000,
  });
  assert.equal(child.stderr.length, 0);
  assert(!child.stdout.includes("PRIVATE"));
  return child;
}

let count = 0, rawCount = 0;
function compare(state, options = {}, completionIntent = false, restarts) {
  const policy = { ...base, ...options };
  const service = makeServicePlanFixture({
    ...(policy.serviceUser ? { user: policy.serviceUser } : {}),
    ...(policy.healthcheck === "Unset" ? {} : { healthcheck: policy.healthcheck === "Disabled" ? disabled : command }),
    ...(policy.readiness === "Unset" ? {} : {
      readiness: policy.readiness === "Disabled" ? disabled : {
        ...command, executionTarget: policy.target.toLowerCase(),
        ...(policy.readinessUser ? { user: policy.readinessUser } : {}),
      },
    }),
    ...(policy.source === "Unrecorded" ? {} : { readinessSource: policy.source.toLowerCase() }),
  });
  const runtime = Schema.decodeUnknownSync(ServiceRunObservation)(
    state === null ? { status: "absent" } : runObservationFromInspectState(state),
  );
  const restartCount = restartCountFromInspect({ RestartCount: restarts });
  const observed = { name: service.name, runtime, state: serviceStateOf(runtime, completionIntent) };
  const data = projectServiceObservation(service, observed, policy.scheduler.toLowerCase());
  const info = { ...data, restartCount };
  const fields = [...probeFields(info), ...restartFields(info)];
  const child = invoke(policy, {
    binding: "Matched", status: capital(runtime.status), completionIntent, restartCount,
    health: runtime.health && capital(runtime.health), exitCode: runtime.exitCode,
  });
  assert.equal(child.exitCode, 0);
  assert.deepEqual(JSON.parse(child.stdout.toString()), {
    status: data.status, health: data.health.state, readiness: data.readiness.state,
    source: data.readiness.source, fields,
  });
  if (state !== null) {
    const result = raw(JSON.stringify(documentFor(state, restarts)), expected, policy, completionIntent);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout.toString()), JSON.parse(child.stdout.toString()));
    rawCount++;
  }
  count++;
}

for (const status of ["created", "running", "paused", "restarting", "dead", "removing", "stopping"]) {
  compare({ Status: status, Running: true, Health: { Status: "healthy" }, ExitCode: 0 });
}
compare(null);
compare({ Running: false });
for (const exitCode of [0, 1, undefined]) {
  for (const intent of [true, false]) compare({ Status: "exited", ExitCode: exitCode }, {}, intent, 0);
}
for (const health of ["healthy", "starting", "unhealthy", "unexpected"]) {
  const state = { Running: true, Health: { Status: health, Log: [{ Output: "PRIVATE" }] } };
  for (const scheduler of ["Native", "Lando", "None"]) {
    for (const healthcheck of ["Unset", "Disabled", "Configured"]) {
      compare(state, { scheduler, healthcheck }, false, 4);
    }
  }
  for (const source of ["Authored", "Contributed", "Unrecorded"]) {
    for (const scope of [{}, { target: "Host" }, { readinessUser: "1000:1000" }]) {
      compare(state, { readiness: "Configured", source, serviceUser: "app-user", ...scope });
    }
  }
  compare(state, { healthcheck: "Configured", readiness: "Disabled", source: "Authored" });
  compare(state, { healthcheck: "Disabled", readiness: "Configured", source: "Contributed" });
}
for (const restarts of [-1, 0.5, "2", Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) {
  compare({ Status: "running" }, { healthcheck: "Configured", serviceUser: "app.grp:_db" }, false, restarts);
}
for (const ExitCode of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]) {
  compare({ Status: "exited", ExitCode }, {}, true);
}
compare(undefined);
for (const Status of ["configured", "initialized", "stopped", " RUNNING ", "", "  ", "unknown"]) {
  compare({ Status, Running: true, Health: { Status: " Healthy " }, ExitCode: 0 }, {}, true);
}
compare({ Running: true, Paused: true, Restarting: true });
compare({ Running: true, Restarting: true });
for (const ExitCode of [0.5, "0", null]) compare({ Status: "exited", ExitCode, OOMKilled: true }, {}, true);
console.log("PASS", rawCount, "raw inspect comparisons");
console.log("PASS", count, "service observation and CLI field comparisons");

// The typed input is downstream of normalization. Invalid normalized evidence must fail closed.
const run = { binding: "Matched", status: "Running", completionIntent: false };
const exited = { ...run, status: "Exited", completionIntent: true };
let refused = 0;
function refuse(policy, observation, code = 3) {
  const child = invoke(policy, observation);
  assert.equal(child.exitCode, code);
  assert.equal(child.stdout.length, 0);
  refused++;
}
for (const exitCode of [Number.MIN_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER + 1]) {
  assert.throws(() => Schema.decodeUnknownSync(ServiceRunObservation)({ status: "exited", exitCode }));
  refuse(base, { ...exited, exitCode });
}
refuse(base, { ...run, binding: "Conflict" });
refuse(base, { ...run, exitCode: 0 });
refuse(base, { ...exited, health: "Healthy" });
refuse(base, { ...run, status: "Absent", restartCount: 0 });
refuse(base, { ...run, restartCount: Number.MAX_SAFE_INTEGER + 1 });
refuse(base, { ...run, restartCount: -1 }, 2);
refuse(base, { ...run, binding: undefined }, 2);
refuse(base, { ...run, labels: "PRIVATE" }, 2);
refuse({ ...base, scheduler: undefined }, run, 2);
refuse({ ...base, source: "Authored" }, run);
refuse({ ...base, readiness: "Configured", target: "Host", readinessUser: "app" }, run);
for (const user of ["", "a:b:c", "a:", "-app", "a\nPRIVATE", "a:/path"]) {
  refuse({ ...base, serviceUser: user }, run);
  refuse({ ...base, readiness: "Configured", readinessUser: user }, run);
}
for (const observation of [{ ...run, health: "Healthy" }, { ...exited, exitCode: 0 }]) {
  const child = invoke(base, { ...observation, binding: "Unverified", restartCount: 42 });
  assert.equal(child.exitCode, 0);
  assert.deepEqual(JSON.parse(child.stdout.toString()), {
    status: "unknown", health: "unknown", readiness: "not-configured", source: "none",
    fields: [{ label: "health", value: "not observed" }, { label: "readiness", value: "not configured" }],
  });
}
console.log("PASS", refused, "refusals and 2 unverified identity controls");

const active = () => documentFor({ Running: true, Health: { Status: "healthy" } }, 12);
let rejected = 0, unknown = 0;
function reject(body, identity) {
  const child = raw(body, identity);
  assert.equal(child.exitCode, 4);
  assert.equal(child.stdout.length, 0);
  rejected++;
}
function suppress(doc) {
  const child = raw(JSON.stringify(doc));
  assert.equal(child.exitCode, 0);
  assert.deepEqual(JSON.parse(child.stdout.toString()), {
    status: "unknown", health: "unknown", readiness: "not-configured", source: "none",
    fields: [{ label: "health", value: "not observed" }, { label: "readiness", value: "not configured" }],
  });
  unknown++;
}
for (const key of ["dev.lando.app", "dev.lando.app-root", "dev.lando.service", "dev.lando.provider"]) {
  const doc = active();
  delete doc.Config.Labels[key];
  suppress(doc);
  doc.Config.Labels[key] = "PRIVATE";
  reject(JSON.stringify(doc));
  delete doc.Id;
  reject(JSON.stringify(doc));
}
for (const key of ["Id", "Config"]) {
  const doc = active();
  delete doc[key];
  suppress(doc);
}
suppress({ ...active(), Config: { Labels: null } });
const body = JSON.stringify(active());
for (const key of Object.keys(expected)) reject(body, { ...expected, [key]: "" });
for (const containerId of ["b".repeat(64), "A".repeat(64), "a".repeat(63)]) reject(body, { ...expected, containerId });
for (const ExitCode of [Number.MIN_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER + 1]) {
  reject(JSON.stringify(documentFor({ Status: "exited", ExitCode })));
}
reject(body.replace('"Id":', '"\\u0049d":"PRIVATE","Id":'));
reject(body.replace('"dev.lando.app":', '"dev.lando.app":"PRIVATE","dev.lando.app":'));
reject(body.padEnd(32769));
assert.equal(raw(body.padEnd(32768)).exitCode, 0);
reject("{");
reject(JSON.stringify({ ...active(), State: { Running: "true" } }));
for (const key of ["dev.lando.role", "com.lando.app", "dev.lando.owner", "dev.lando.data-root",
  "dev.lando.scratch", "dev.lando.scratch-id"]) {
  const doc = active();
  doc.Config.Labels[key] = "PRIVATE";
  reject(JSON.stringify(doc));
}
reject(JSON.stringify({ ...active(), ID: "b".repeat(64) }));
reject(body.replace('"dev.lando.app":', '"dev.lando.\\u0061pp":"PRIVATE","dev.lando.app":'));
for (const root of ["relative", "/a/..", "/a\\.\\b"]) reject(body, { ...expected, root });
const scoped = active();
scoped.Config.Labels["dev.lando.owner"] = "PRIVATE-owner";
scoped.Config.Labels["dev.lando.data-root"] = "PRIVATE-root";
const scope = { ...expected, owner: "PRIVATE-owner", dataRoot: "PRIVATE-root" };
assert.equal(JSON.parse(raw(JSON.stringify(scoped), scope).stdout.toString()).status, "running");
assert.equal(JSON.parse(raw(body, scope).stdout.toString()).status, "unknown");
reject(JSON.stringify(scoped), { ...scope, owner: "other" });
console.log("PASS", rejected, "raw refusals and", unknown, "incomplete identity controls");
