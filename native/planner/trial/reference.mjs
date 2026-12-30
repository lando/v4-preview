// Synthetic plan and pure request lowering only. Never dispatch these requests.
import assert from "node:assert/strict";
import { CurrentExecutableAppPlan } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { CREATE_CONFIG_LABEL } from "../../../container-runtime/src/create-fingerprint.ts";
import { completionIntentServices } from "../../../container-runtime/src/dependency-gates.ts";
import { dockerLifecycleDialect } from "../../../container-runtime/src/dialect.ts";
import { lowerServiceCreate } from "../../../container-runtime/src/service-create-lowering.ts";
import { buildServiceCreateRequest } from "../../../container-runtime/src/service-create-request.ts";
import { selectRebuildPlan } from "../../../engine/src/operations/service-selection.ts";

const provider = "docker";
const artifact = { kind: "ref", ref: "busybox:1.37" };
const db = makeServicePlanFixture({ name: "db", type: "fixture", provider, artifact });
const web = makeServicePlanFixture({
  name: "web",
  type: "fixture",
  provider,
  artifact,
  dependsOn: [{ service: "db", condition: "service_completed_successfully", required: true }],
});
const plan = makeExecutableAppPlanFixture({
  id: "demo",
  name: "demo",
  root: "/synthetic",
  slug: "demo",
  provider,
  services: { db, web },
});
const encoded = Schema.encodeSync(CurrentExecutableAppPlan)(plan);

function step(service, gate) {
  const lowered = Result.getOrThrow(
    lowerServiceCreate(plan, service, dockerLifecycleDialect, { stage: "prepared" }),
  );
  const name = lowered.hostname;
  const request = Result.getOrThrow(buildServiceCreateRequest(plan, service, lowered, { name }));
  const fingerprint = request.body.Labels[CREATE_CONFIG_LABEL];
  assert.match(fingerprint, /^v5:[0-9a-f]{64}$/);
  return {
    service: service.name,
    name,
    artifact: service.artifact,
    gate,
    dependencies: service.dependsOn,
    fingerprint,
    request: { method: "POST", ...request },
  };
}

function inspect(document, requested = ["web"]) {
  const stdin = Buffer.from(JSON.stringify({ document, requested }));
  return Bun.spawnSync([process.argv[2]], { stdin, env: {} });
}

const input = JSON.stringify(encoded);
const reversed = JSON.stringify({
  ...encoded,
  services: { web: encoded.services.web, db: encoded.services.db },
});
for (const requested of [["web"], ["db"]]) {
  const selected = Effect.runSync(selectRebuildPlan(plan, requested));
  const completion = completionIntentServices(selected);
  const expected = {
    id: plan.id,
    root: plan.root,
    provider,
    primary: plan.primaryService,
    requested,
    steps: Object.values(selected.services).map((service) =>
      step(service, completion.has(service.name) ? "Completed" : "Running"),
    ),
  };
  for (const document of [input, reversed]) {
    const actual = inspect(document, requested);
    assert.equal(actual.exitCode, 0, actual.stderr.toString());
    assert.equal(actual.stderr.length, 0);
    // Match wire JSON, omitting undefined fields such as the image's inherited command.
    assert.deepEqual(JSON.parse(actual.stdout.toString()), JSON.parse(JSON.stringify(expected)));
  }
}

let refusals = 0;
function refuse(text, label, requested) {
  const result = inspect(text, requested);
  assert.equal(result.exitCode, 2, label);
  assert.equal(result.stdout.length, 0, label);
  assert.equal(result.stderr.toString(), '"Unsupported"\n', label);
  refusals++;
}

function mutate(path, value) {
  const changed = structuredClone(encoded);
  const keys = path.split(".");
  const key = keys.pop();
  const target = keys.reduce((obj, field) => obj[field], changed);
  if (value === undefined) {
    assert(Object.hasOwn(target, key), path);
    delete target[key];
  } else target[key] = value;
  refuse(JSON.stringify(changed), path);
}

for (const field of [
  "valueModel",
  "events",
  "services.db",
  "services.web.artifact",
  "services.db.processUser",
]) {
  mutate(field, undefined);
}
for (const [field, value] of Object.entries({
  valueModel: 2,
  id: "alternate",
  name: "alternate",
  "metadata.runtime": 3,
  "metadata.source": "alternate",
  "metadata.resolvedAt": "2026-05-10T18:52:00.000Z",
  "services.other": encoded.services.db,
  provider: "podman",
  primaryService: "db",
  root: "relative",
  slug: "bad/name",
  events: { "post-start": ["synthetic"] },
  extensions: { extra: true },
  routes: [{}],
  stores: [{}],
  fileSync: [{}],
  extra: "synthetic",
  "services.web.name": "db",
  "services.web.dependsOn": [],
  "services.web.dependsOn.0.service": "missing",
  "services.web.dependsOn.0.condition": "service_started",
  "services.web.dependsOn.0.required": false,
  "services.web.dependsOn.0.extra": true,
  "services.db.dependsOn": [{ service: "web", condition: "service_started", required: true }],
}))
  mutate(field, value);

for (const service of ["db", "web"]) {
  for (const [field, value] of Object.entries({
    provider: "podman",
    "artifact.kind": "build",
    type: "alternate",
    "metadata.runtime": 3,
    "metadata.extra": true,
    "processUser.source": "alternate",
    "artifact.ref": "busybox:latest",
    "artifact.extra": true,
    processUser: { source: "user", user: "fixture" },
    environment: { LOG_LEVEL: "private-fixture" },
    credentials: { password: "synthetic" },
    helper: true,
    fingerprint: "v5:synthetic",
    command: ["synthetic"],
    entrypoint: ["synthetic"],
    mounts: [{}],
    endpoints: [{}],
    routes: [{}],
    hostAliases: ["synthetic"],
    extensions: { compose: { privileged: true } },
    extra: true,
  }))
    mutate(`services.${service}.${field}`, value);
}
refuse(input.padEnd(65537, " "), "oversized");
refuse(input.slice(0, -1), "truncated");
refuse(input + input, "multiple documents");
refuse(input.replace('"valueModel":1', '"valueModel":2,"valueModel":1'), "duplicate marker");
for (const selection of [[], ["missing"], ["web", "db"], ["db", "db"]]) {
  refuse(input, "selection", selection);
}
refuse(input.replace('"db":{', '"d\\u0062":{},"db":{'), "escaped duplicate");
refuse(input.replace("busybox:1.37", "${{ secrets.image }}"), "expression");
refuse(reversed.replace("busybox:1.37", "other"), "invalid unselected service", ["db"]);
console.log(`Executable plan passed: 4 selections, 6 exact Docker requests, ${refusals} refusals.`);
