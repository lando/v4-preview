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
function invoke(policy, run) {
  const child = Bun.spawnSync([process.argv[2]], {
    stdin: Buffer.from(JSON.stringify({ policy, run })), env: {}, timeout: 5000,
  });
  assert.equal(child.stderr.length, 0);
  assert(!child.stdout.includes("PRIVATE"));
  return child;
}

let count = 0;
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
