// Direct upstream fixtures. The command healthcheck is a value only.
import assert from "node:assert/strict";
import { AbsolutePath, AppId, CurrentExecutableAppPlan, ProviderId, ServiceName, type ServiceDependencyCondition } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Exit, Result, Schema } from "effect";
import { selectRebuildPlan } from "../../../engine/src/operations/service-selection.ts";
import { commonContainerLabels } from "../../../container-runtime/src/service-create-request.ts";
import { runServiceStartSchedule } from "../../../container-runtime/src/service-start-schedule.ts";

const provider = ProviderId.make("docker");
const db = ServiceName.make("db");
const web = ServiceName.make("web");

function fixture(condition: ServiceDependencyCondition, required: boolean) {
  const artifact = { kind: "ref", ref: "busybox:1.37" } as const;
  const healthcheck = {
    kind: "command", command: ["pg_isready"], intervalSeconds: 0, timeoutSeconds: 5, retries: 1,
  } as const;
  return makeExecutableAppPlanFixture({
    id: AppId.make("demo"), name: "demo", slug: "demo", root: AbsolutePath.make("/synthetic"), provider,
    services: {
      web: makeServicePlanFixture({ name: web, type: "fixture", provider, artifact, dependsOn: [{ service: db, condition, required }] }),
      db: makeServicePlanFixture({
        name: db, type: "fixture", provider, artifact, ...(condition === "service_healthy" ? { healthcheck } : {}),
      }),
    },
  });
}

async function observe(
  target: ServiceName,
  condition: ServiceDependencyCondition,
  required: boolean,
  exitCode: number,
  cancel = false,
) {
  const full = fixture(condition, required);
  // The existing app oracle also uses this closure for targeted Start.
  const plan = await Effect.runPromise(selectRebuildPlan(full, [target]));
  if (condition === "service_completed_successfully" && required) {
    const keys = Object.values(plan.services).map(service =>
      Result.getOrThrow(commonContainerLabels(plan, service))["dev.lando.create-config"]);
    assert.deepEqual(keys, [
      "v5:b5ce9185a64e75c7c688ebe4939717285cf8776c3f10d34e499f9a5eb9f178c4",
      ...(target === web ? ["v5:c1ded333c3c84a8d061549108b139bbb5c6076645f407529907869bdf806ddc8"] : []),
    ]);
  }
  const attempted: string[] = [];
  const checks: string[] = [];
  const exit = await Effect.runPromiseExit(runServiceStartSchedule(plan, {
    startService: (service, admit) => Effect.gen(function* () {
      if ((yield* admit)._tag === "Blocked") return { changed: false, gateBlocked: true as const };
      attempted.push(service.name);
      return { changed: true };
    }),
    execHealthcheck: service => Effect.gen(function* () {
      assert.equal(service.name, db);
      assert.deepEqual(attempted, [db]);
      checks.push("health");
      if (cancel) return yield* Effect.interrupt;
      return { exitCode };
    }),
    waitForExit: service => Effect.gen(function* () {
      assert.equal(service.name, db);
      assert.deepEqual(attempted, [db]);
      checks.push("exit");
      if (cancel) return yield* Effect.interrupt;
      return { dependencyExit: { containerId: "b".repeat(64), status: "exited" as const, exitCode } };
    }),
  }));
  if (cancel) {
    assert(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    return { selected: Object.keys(plan.services), attempted, checks, blocked: [], cancelled: true };
  }
  assert(Exit.isSuccess(exit));
  const result = exit.value;
  assert.equal(result._tag, "Settled");
  assert.equal(result.changed, true);
  const blocked = result.blocked.map(row => {
    assert.equal(row.service, web);
    assert.equal(row.dependency, db);
    assert.equal(row.lastExitCode ?? row.dependencyExit?.exitCode, exitCode);
    return row.unmetGate;
  });
  return { selected: Object.keys(plan.services), attempted, checks, blocked, cancelled: false };
}

const expected = [];
for (const target of [db, web]) {
  for (const condition of ["service_started", "service_healthy", "service_completed_successfully"] as const) {
    for (const required of [true, false]) {
      for (const code of [0, 7]) expected.push(await observe(target, condition, required, code));
      if (target === web && condition !== "service_started") {
        expected.push(await observe(target, condition, required, 0, true));
      }
    }
  }
}
const child = Bun.spawnSync([Bun.argv[2]!], { env: {}, stdin: "ignore", timeout: 5000 });
assert.equal(child.exitCode, 0);
assert.equal(child.stderr.length, 0);
assert.deepEqual(JSON.parse(child.stdout.toString()), expected);
console.log("PASS", expected.length, "selection and scheduler comparisons");

// Drive the same compiled caller that passed the app's exact request oracle.
const completion = "service_completed_successfully";
const document = JSON.stringify(Schema.encodeSync(CurrentExecutableAppPlan)(fixture(completion, true)));
for (const target of [db, web]) {
  const rows = [await observe(target, completion, true, 0)];
  if (target === web) {
    rows.push(await observe(web, completion, true, 7), await observe(web, completion, true, 0, true));
  }
  const stdin = Buffer.from(JSON.stringify({ document, requested: [target], traces: true }));
  const run = Bun.spawnSync([Bun.argv[3]!], { env: {}, stdin, timeout: 5000 });
  assert.equal(run.exitCode, 0);
  assert.equal(run.stderr.length, 0);
  assert.deepEqual(JSON.parse(run.stdout.toString()), rows);
}
console.log("PASS 4 composed scheduler comparisons, lost confirmation and projection refusals");
