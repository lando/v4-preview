// Run in reference.sh's disposable tree. No socket client is constructed.
// Compare the prepared request separately from bringUp's status handling:
// real apply adds helper mounts, environment delivery and network work.
import assert from "node:assert/strict";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { appIdentityKey, AbsolutePath, AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { dockerLifecycleDialect } from "../../container-runtime/src/dialect.ts";
import type { EngineHttpApi, EngineHttpRequest } from "../../container-runtime/src/engine-api.ts";
import { networkOwnershipLabels, serviceContainerOwnershipProblem } from "../../container-runtime/src/native-ownership.ts";
import { bringUp } from "../../container-runtime/src/podman/bring-up.ts";
import { lowerServiceCreate } from "../../container-runtime/src/service-create-lowering.ts";
import { buildServiceCreateRequest } from "../../container-runtime/src/service-create-request.ts";
import { postServiceLifecycle } from "../../container-runtime/src/service-lifecycle.ts";
import { runServiceStartSchedule } from "../../container-runtime/src/service-start-schedule.ts";
import { runServiceStopSchedule } from "../../container-runtime/src/service-stop-schedule.ts";
import { stopContainer } from "../../container-runtime/src/stop-container.ts";

const fixture = Bun.argv[2];
assert(fixture);
const provider = ProviderId.make("docker");
const ctx = { providerId: provider, env: {}, remediation: "Check fixture." };
const web = ServiceName.make("web");
const db = ServiceName.make("db");
const ids = { web: "a".repeat(64), db: "b".repeat(64) };
const name = (service: string) => "lando-demo--" + service;
type Service = keyof typeof ids;
type Shape = "single" | "pair" | "job";
type Action = "create" | "start" | "stop";
type Reply = { status: number; body?: object };
interface Check {
  action: Action;
  status: number;
  shape?: Shape;
  exited?: boolean;
  ownedConflict?: boolean;
  labels?: Record<string, string>;
}
interface Expectation {
  commit: boolean;
  changed: number;
  posts: readonly EngineHttpRequest[];
  afterStop?: EngineHttpRequest;
}
const artifact = { kind: "ref", ref: "busybox:1.37" } as const;

function planFor(shape: Shape) {
  const condition = shape === "pair" ? "service_healthy" : "service_completed_successfully";
  const services = {
    ...(shape === "single" ? {} : { db: makeServicePlanFixture({ name: db, provider, artifact }) }),
    web: makeServicePlanFixture({
      name: web, provider, artifact,
      dependsOn: shape === "single" ? [] : [{ service: db, condition, required: true }],
    }),
  };
  return makeExecutableAppPlanFixture({
    id: AppId.make("demo"), root: AbsolutePath.make("/synthetic"), slug: "demo", provider, services,
  });
}

const plan = planFor("single");
function createRequest(shape: Shape, service: Service) {
  const app = planFor(shape);
  const spec = app.services[service];
  assert(spec);
  const lowered = Result.getOrThrow(lowerServiceCreate(app, spec, dockerLifecycleDialect));
  const request = Result.getOrThrow(buildServiceCreateRequest(app, spec, lowered, { name: name(service) }));
  return { method: "POST" as const, ...request };
}

const response = (status: number, body = {}) => Effect.succeed({ status, body: JSON.stringify(body) });

const labelsFor = (shape: Shape, service: Service) =>
  createRequest(shape, service).body.Labels as Record<string, string>;

async function createAccepted(status: number, ownedConflict = false) {
  let attempted = false;
  let created = false;
  let running = false;
  const api: EngineHttpApi = {
    request: ({ method, path }) => {
      if (path.startsWith("/containers/json?")) return response(200, []);
      if (method === "GET" && path.startsWith("/networks/")) {
        return response(200, { Id: "network", Name: path.slice(10), Driver: "bridge", Labels: networkOwnershipLabels(plan) });
      }
      if (method === "GET" && path.endsWith("/json")) {
        if (!created && !(attempted && ownedConflict)) return response(404);
        return response(200, {
          Id: ids.web, Name: "/" + name(web), Config: { Env: [], Labels: labelsFor("single", "web") },
          State: { Running: running },
        });
      }
      if (method === "POST" && path.startsWith("/containers/create?")) {
        attempted = true;
        created = status === 201 || status === 200;
        return response(status, created ? { Id: ids.web } : {});
      }
      if (method === "PUT" && path.includes("/archive?")) return response(200);
      if (method === "POST" && path.endsWith("/connect")) return response(200);
      if (method === "POST" && path.endsWith("/start")) {
        running = true;
        return response(204);
      }
      assert.fail(`unexpected TS request ${method} ${path}`);
    },
  };
  const result = await Effect.runPromise(Effect.result(bringUp(plan, {
    api, ctx, dialect: dockerLifecycleDialect,
    helperTarget: { os: "linux", arch: "x64" },
    resolveContainerHelper: (target) => Effect.succeed({
      target, digest: "1".repeat(64), path: AbsolutePath.make("/synthetic/lando-container-helper"),
    }),
  })));
  assert(attempted);
  if (Result.isFailure(result)) {
    assert("operation" in result.failure);
    assert.equal(result.failure.operation, "bringUp.create");
  }
  return Result.isSuccess(result);
}

async function expected(check: Check): Promise<Expectation> {
  const { action, status, shape = "single" } = check;
  const requests: EngineHttpRequest[] = [];
  const api: EngineHttpApi = {
    request: (req) => {
      requests.push(req);
      return req.method === "GET"
        ? response(200, { State: { Status: check.exited ? "exited" : "running", Running: !check.exited } })
        : response(status);
    },
  };
  if (action === "create") {
    const commit = await createAccepted(status, check.ownedConflict);
    const targets: Service[] = shape === "single" ? ["web"] : ["db", "web"];
    return { commit, changed: commit && !check.ownedConflict ? targets.length : 0, posts: targets.map((s) => createRequest(shape, s)) };
  }
  if (action === "start") {
    const labels = { ...labelsFor(shape, "web"), ...check.labels };
    const problem = serviceContainerOwnershipProblem(labels, {
      app: plan.id, appRoot: plan.root, service: web, providerId: provider,
    });
    if (problem !== undefined) return { commit: false, changed: 0, posts: [] };
    const result = await Effect.runPromise(Effect.result(
      postServiceLifecycle(plan, { app: plan.id, service: web }, "start", { api, ctx }),
    ));
    const commit = Result.isSuccess(result);
    return { commit, changed: commit && status !== 304 ? 1 : 0, posts: requests };
  }
  const result = await Effect.runPromise(Effect.result(stopContainer(
    { appId: plan.id, providerId: provider, service: web, containerId: ids.web },
    { api, ctx, grace: { kind: "unknown" } },
  )));
  return {
    commit: Result.isSuccess(result),
    changed: Result.isSuccess(result) && result.success.changed ? 1 : 0,
    posts: requests.slice(0, 1),
    afterStop: requests[1],
  };
}

// The TS entrypoints have different preflight and helper responsibilities.
// Compare the common operation requests and validate all fixture-only reads.
async function compare(check: Check) {
  const { action, shape = "single", status, exited = false } = check;
  const reference = await expected(check);
  const child = Bun.spawn([fixture, action, shape], { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: {} });
  const watchdog = setTimeout(() => child.kill(), 5000);
  const present = new Set<Service>(action === "create" ? [] : ["web"]);
  const reads: Record<Service, number> = { web: 0, db: 0 };
  let post = 0;
  let afterStop = false;
  let finished = false;
  let buffer = "";
  try {
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      while (buffer.includes("\n")) {
        const end = buffer.indexOf("\n");
        const request = JSON.parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        assert(!finished);
        if ("outcome" in request) {
          assert.equal(request.outcome, reference.commit ? "commit" : "rollback", JSON.stringify(check));
          assert.equal(request.changed, reference.changed, JSON.stringify(check));
          if (reference.commit) assert.equal(request.reason, "");
          else if (check.labels) assert.equal(request.reason, "Refusal.Foreign");
          else assert.equal(request.reason, "Refusal." + action.charAt(0).toUpperCase() + action.slice(1) + "Failed");
          finished = true;
          continue;
        }
        let reply: Reply;
        if (request.method === "POST") {
          assert.deepEqual(request, JSON.parse(JSON.stringify(reference.posts[post++])));
          const target: Service = request.path.endsWith(name("db")) ? "db" : "web";
          assert(reads[target] >= 2, "expected preflight and recheck before writing");
          if (action === "create" && reference.commit) present.add(target);
          reply = action === "create" && reference.commit && !check.ownedConflict ? { status, body: { Id: ids[target] } } : { status };
        } else {
          const service = (["web", "db"] as const).find((key) =>
            request.path === `/containers/${name(key)}/json` || request.path === `/containers/${ids[key]}/json`);
          assert(service && (service === "web" || shape !== "single"));
          assert.deepEqual(request, { method: "GET", path: request.path });
          reads[service]++;
          // The fixture additionally requires evidence of absence on stop 404.
          if (action === "stop" && post > 0 && status === 404) {
            assert.equal(request.path, "/containers/" + name(service) + "/json");
            present.delete(service);
          } else if (action === "stop" && post > 0) {
            assert.deepEqual(request, reference.afterStop);
            afterStop = true;
          }
          const state = action === "create" ? "created" : action === "stop"
            ? (post && exited ? "exited" : "running") : (post && reference.commit ? "running" : "exited");
          const labels = labelsFor(shape, service);
          reply = present.has(service) ? {
            status: 200,
            body: {
              Id: ids[service], Name: "/" + name(service), Config: { Labels: { ...labels, ...check.labels } },
              State: { Status: state, Running: state === "running" },
            },
          } : { status: 404 };
        }
        child.stdin.write(JSON.stringify(reply) + "\n");
        await child.stdin.flush();
      }
    }
    assert.equal(buffer, "");
    assert(finished, await child.stderr.text());
    assert.equal(await child.exited, reference.commit ? 0 : 1);
    assert(reads.web > 0, "expected a preflight inspection");
    assert.equal(post, reference.posts.length);
    assert.equal(afterStop, Boolean(reference.afterStop));
  } finally {
    clearTimeout(watchdog);
    child.stdin.end();
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
}

const checks: Check[] = [];
for (const action of ["create", "start", "stop"] as const) {
  for (const status of [200, 201, 204, 304, 400, 404, 409, 500]) {
    checks.push({ action, status, exited: action === "stop" && (status === 204 || status === 304) });
  }
}
checks.push(
  { action: "stop", status: 500, exited: true },
  { action: "create", status: 409, ownedConflict: true },
  { action: "start", status: 204, labels: { "dev.lando.owner": appIdentityKey("owner", plan.root) } },
  { action: "create", status: 201, shape: "pair" },
  { action: "create", status: 201, shape: "job" },
);
for (const key of [
  "dev.lando.app", "dev.lando.app-root", "dev.lando.service", "dev.lando.provider", "dev.lando.owner",
  "dev.lando.role", "dev.lando.scratch", "dev.lando.scratch-id", "dev.lando.data-root", "com.lando.app",
]) {
  checks.push({ action: "start", status: 204, labels: { [key]: "other" } });
}
for (const check of checks) await compare(check);
console.log(`PASS ${checks.length} in-memory lifecycle comparisons`);

// Compare the actual attempts, including failed operations. A blocked consumer
// is never an attempt, even though the scheduler records its disposition.
async function startAttempts(exitCode: number) {
  const attempts: string[] = [];
  const dependencyExit = { containerId: ids.db, status: "exited" as const, exitCode };
  let waits = 0;
  const result = await Effect.runPromise(runServiceStartSchedule(planFor("job"), {
    startService: (service, admit) => Effect.gen(function* () {
      if ((yield* admit)._tag === "Blocked") return { changed: false, gateBlocked: true as const };
      if (service.name === web) assert.equal(waits, 1);
      attempts.push(service.name);
      return { changed: true };
    }),
    waitForExit: (service) => Effect.sync(() => {
      assert.equal(service.name, db);
      assert.deepEqual(attempts, [db]);
      waits++;
      return { dependencyExit };
    }),
    execHealthcheck: () => Effect.die("completion gates do not run healthchecks"),
  }));
  assert.equal(waits, 1);
  const blocked = exitCode === 0 ? [] : [{ service: web, unmetGate: "db:completed", dependency: db, dependencyExit }];
  assert.deepEqual(result, { _tag: "Settled", changed: true, blocked });
  return attempts;
}

async function stopAttempts(failWeb: boolean) {
  const attempts: string[] = [];
  const pair = planFor("pair");
  const error = new ProviderUnavailableError({
    providerId: provider, operation: "bringDown.stop", message: "Synthetic stop failure.", remediation: ctx.remediation,
  });
  const result = await Effect.runPromise(runServiceStopSchedule(pair, {
    concurrency: 2,
    stop: (service) => Effect.suspend(() => {
      attempts.push(service.name);
      return failWeb && service.name === web ? Effect.fail(error) : Effect.succeed(service.name);
    }),
  }));
  assert.deepEqual(result, failWeb ? [
    { _tag: "Failed", service: pair.services.web, error },
    { _tag: "NotAttempted", service: pair.services.db, by: [web] },
  ] : [
    { _tag: "Stopped", service: pair.services.web, value: web },
    { _tag: "Stopped", service: pair.services.db, value: db },
  ]);
  return attempts;
}

const schedule = Bun.argv[3];
if (schedule !== undefined) {
  const traces = {
    failed: await startAttempts(1),
    retry: await startAttempts(0),
    stopFailure: await stopAttempts(true),
    stop: await stopAttempts(false),
  };
  const child = Bun.spawnSync([schedule], { stdin: "ignore", env: {}, timeout: 5000 });
  assert.equal(child.exitCode, 0, child.stderr.toString());
  assert.equal(child.stderr.length, 0);
  assert.deepEqual(JSON.parse(child.stdout.toString()), traces);
  console.log("PASS 4 dependency schedule comparisons");
}
