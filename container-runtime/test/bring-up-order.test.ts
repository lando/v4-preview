import { expect, test } from "bun:test";
import { ServiceStartError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Option, Result, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import type { EngineHttpRequest, PodmanApiClient } from "../src/engine-api.ts";
import { PARKED_LABEL } from "../src/labels.ts";
import { DEPENDENCY_GATE_OPERATION } from "../src/start-failure.ts";
import { ownedNetworkInspection } from "./network-inspection-fixture.ts";
import { installSupervisedExecFixture, supervisedExecFixtureOptions } from "./support/exec-supervision.ts";
import { bringUp, commonContainerLabels, withServiceStartLogs } from "./support/service-creation.ts";

const providerId = ProviderId.make("lando");

test("log-tail enrichment preserves listener evidence", () => {
  const listener = {
    service: "db",
    port: 6380,
    transport: "tcp",
    basis: "probe-target",
    state: "loopback-only",
    listening: [{ address: "127.0.0.1", port: 6380 }],
  } as const;
  const error = new ServiceStartError({
    providerId: "lando",
    operation: "bringUp",
    service: "web",
    message: "Failed",
    remediation: "Fix db.",
    listener,
  });
  expect(
    withServiceStartLogs(error, {
      logTail: { service: "db", lines: ["failure"], truncated: false },
      findings: {},
    }).listener,
  ).toEqual(listener);
});
const ctx = { providerId: "podman", remediation: "Run `lando setup` and retry.", env: {} } as const;
const appId = AppId.make("bring-up-order-app");
const dbName = ServiceName.make("db");
const dependentNames = {
  web: ServiceName.make("web"),
  cache: ServiceName.make("cache"),
};

const servicePlan = (name: ServicePlan["name"]): ServicePlan =>
  makeServicePlanFixture({
    name,
    type: "generic",
    provider: providerId,
    artifact: { kind: "ref", ref: "debian:12.11-slim" },
  });

const planWithDependency = (dependentName: ServicePlan["name"], required: boolean): AppPlan => {
  const db: ServicePlan = makeServicePlanFixture({
    ...servicePlan(dbName),
    healthcheck: {
      kind: "command",
      command: ["pg_isready"],
      intervalSeconds: 0,
      timeoutSeconds: 5,
      retries: 1,
    },
  });
  const dependent: ServicePlan = makeServicePlanFixture({
    ...servicePlan(dependentName),
    dependsOn: [{ service: dbName, condition: "service_healthy", required }],
  });

  return makeExecutableAppPlanFixture({
    id: appId,
    name: "Bring Up Order App",
    slug: "bring-up-order-app",
    root: AbsolutePath.make("/tmp/bring-up-order-app"),
    provider: providerId,
    services: { [dependentName]: dependent, [dbName]: db },
    primaryService: undefined,
  });
};

test("failed dependency observes its own TCP namespace alongside its logs", async () => {
  const original = planWithDependency(dependentNames.web, true);
  const db = original.services[dbName];
  if (db === undefined) throw new TypeError("Missing db");
  const plan = makeAppPlanFixture({
    ...original,
    services: {
      ...original.services,
      [dbName]: makeServicePlanFixture({
        ...db,
        endpoints: [{ kind: "internal", protocol: "tcp", port: 6380, primary: true }],
        listenerAuthority: { owner: "launcher", daemon: "Redis", port: 6380, setting: "--port 6380" },
      }),
    },
    primaryService: original.primaryService,
  });
  const fake = makePodmanApi(1);
  const observed: string[] = [];
  const api: PodmanApiClient = {
    ...fake.api,
    request: (request) => {
      const body = request.body;
      if (
        request.path.endsWith("/exec") &&
        typeof body === "object" &&
        body !== null &&
        "Cmd" in body &&
        Array.isArray(body.Cmd) &&
        body.Cmd[0] === "cat"
      ) {
        observed.push(request.path);
        return Effect.succeed({ status: 201, body: '{"Id":"listener"}' });
      }
      if (request.path === "/exec/listener/json")
        return Effect.succeed({ status: 200, body: '{"ExitCode":1}' });
      if (fake.api.request === undefined) throw new TypeError("Missing request");
      return fake.api.request(request);
    },
    stream: (request) => {
      if (request.path !== "/exec/listener/start") return Stream.empty;
      const payload = new TextEncoder().encode(
        "sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n0: 00000000:18EB 00000000:0000 0A 0:0 0:0 0 0 0 1\n",
      );
      const frame = new Uint8Array(8 + payload.length);
      frame[0] = 1;
      new DataView(frame.buffer).setUint32(4, payload.length);
      frame.set(payload, 8);
      return Stream.make(frame);
    },
  };
  const error = await Effect.runPromise(Effect.flip(bringUp(plan, { api, ctx })));
  expect(error).toMatchObject({
    _tag: "ServiceStartError",
    service: "web",
    listener: { service: "db", port: 6380, state: "not-listening" },
  });
  expect(observed).toEqual(["/containers/lando-bring-up-order-app--db/exec"]);
  if (error._tag !== "ServiceStartError") throw error;
  expect(error.remediation.split("\n").slice(0, 2)).toEqual([
    "Make db listen on 6380, or set `port: 6379` if that is the port it uses.",
    "Pass `--port 6380` to Redis in your command or entrypoint; Lando sets the listener from port: only in its own launcher.",
  ]);
});

const makePodmanApi = (
  healthExitCode: number,
  existing: ReadonlyArray<string> = [],
  failedStarts: ReadonlyArray<string> = [],
  alreadyRunning: ReadonlyArray<string> = [],
  networkOwner: AppPlan = planWithDependency(dependentNames.web, true),
) => {
  const labelFor = (name: string): Readonly<Record<string, string>> =>
    commonContainerLabels(
      planWithDependency(dependentNames.web, true),
      name.endsWith("-db")
        ? (planWithDependency(dependentNames.web, true).services[dbName] ?? servicePlan(dbName))
        : name.endsWith("-api")
          ? servicePlan(ServiceName.make("api"))
          : name.endsWith("-cache")
            ? servicePlan(dependentNames.cache)
            : servicePlan(dependentNames.web),
    );
  const requests: string[] = [];
  const containers = new Set(existing);
  const running = new Set(alreadyRunning);
  const failedStartNames = new Set(failedStarts);
  const ids = new Map<string, string>(existing.map((name) => [name, `id-${name}-original`]));
  const inspectLabels = new Map<string, Readonly<Record<string, string>>>(
    existing.map((name) => [name, labelFor(name)]),
  );
  let createdSeq = 0;
  const record = (request: EngineHttpRequest) => requests.push(`${request.method} ${request.path}`);
  const resolveName = (ref: string | undefined): string | undefined => {
    if (ref === undefined) return undefined;
    if (containers.has(ref) || ids.has(ref)) return ref;
    for (const [name, id] of ids) {
      if (id === ref) return name;
    }
    return ref;
  };
  const api: PodmanApiClient = {
    info: Effect.succeed({ host: { arch: "x64" }, version: { Version: "6.0.0" } }),
    ping: Effect.succeed(undefined),
    request: (request) => {
      record(request);
      const waitMatch = request.path.match(/\/containers\/([^/?]+)\/wait$/u);
      if (request.method === "POST" && waitMatch !== null) {
        const waitName = resolveName(waitMatch[1]);
        if (waitName !== undefined && running.has(waitName)) {
          // Hold like a real engine until green readiness cancels the wait fiber.
          return Effect.never;
        }
        return Effect.succeed({ status: 200, body: "7" });
      }
      return Effect.sync(() => {
        if (request.method === "GET" && request.path.startsWith("/containers/json?")) {
          return { status: 200, body: "[]" };
        }
        const containerMatch = request.path.match(/^\/containers\/([^/?]+)/u);
        const name = resolveName(containerMatch?.[1]);
        if (request.method === "GET" && request.path.startsWith("/networks/")) {
          const networkName = decodeURIComponent(request.path.slice("/networks/".length));
          return {
            status: 200,
            body: JSON.stringify(ownedNetworkInspection(networkOwner, networkName)),
          };
        }
        if (request.method === "GET" && request.path.endsWith("/json") && name !== undefined) {
          return containers.has(name)
            ? {
                status: 200,
                body: JSON.stringify({
                  Id: ids.get(name),
                  Config: {
                    Labels: inspectLabels.get(name) ?? labelFor(name),
                  },
                  State: { Running: running.has(name) },
                }),
              }
            : { status: 404, body: "{}" };
        }
        if (request.method === "POST" && request.path.startsWith("/containers/create?name=")) {
          const created = request.path.slice("/containers/create?name=".length);
          containers.add(created);
          createdSeq += 1;
          const createdId = `id-${created}-created-${createdSeq}`;
          ids.set(created, createdId);
          // New creates carry the live planned labels from the create body when present.
          const decodedBody = Schema.decodeUnknownOption(
            Schema.Struct({ Labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
          )(request.body);
          const bodyLabels =
            Option.isSome(decodedBody) && decodedBody.value.Labels !== undefined
              ? decodedBody.value.Labels
              : labelFor(created);
          inspectLabels.set(created, bodyLabels);
          return { status: 201, body: JSON.stringify({ Id: createdId }) };
        }
        if (request.method === "POST" && request.path.endsWith("/start") && name !== undefined) {
          if (failedStartNames.has(name)) {
            return { status: 500, body: '{"message":"synthetic start failure"}' };
          }
          running.add(name);
          return { status: 204, body: "" };
        }
        if (request.method === "POST" && request.path.endsWith("/exec")) {
          return { status: 201, body: '{"Id":"health-exec"}' };
        }
        if (request.method === "GET" && request.path === "/exec/health-exec/json") {
          return { status: 200, body: JSON.stringify({ ExitCode: healthExitCode }) };
        }
        if (request.method === "POST" && request.path.endsWith("/stop") && name !== undefined) {
          running.delete(name);
          return { status: 204, body: "" };
        }
        if (request.method === "DELETE" && name !== undefined) {
          containers.delete(name);
          running.delete(name);
          ids.delete(name);
          inspectLabels.delete(name);
          return { status: 204, body: "" };
        }
        return { status: 204, body: "" };
      });
    },
    stream: (request) => {
      record(request);
      return Stream.empty;
    },
  };
  installSupervisedExecFixture(api);
  const execCommands: ReadonlyArray<string>[] = [];
  const supervisedRequest = api.request;
  if (supervisedRequest === undefined) throw new TypeError("Expected request transport");
  Object.assign(api, {
    request: (input: EngineHttpRequest) => {
      const body = input.body as { readonly Cmd?: ReadonlyArray<string> } | undefined;
      if (input.method === "POST" && input.path.endsWith("/exec") && body?.Cmd !== undefined)
        execCommands.push(body.Cmd);
      return supervisedRequest(input);
    },
  });
  return { api, requests, ids, running, failedStartNames, execCommands, inspectLabels };
};

/** True when bring-up started `containerName`, by planned name or by its native id. */
const requestStarted = (
  requests: ReadonlyArray<string>,
  containerName: string,
  ids?: ReadonlyMap<string, string>,
): boolean => {
  const identity = ids?.get(containerName);
  return requests.some((request) => {
    if (!request.startsWith("POST /containers/") || !request.endsWith("/start")) return false;
    const ref = request.slice("POST /containers/".length, -"/start".length);
    return (
      ref === containerName ||
      (identity !== undefined && ref === identity) ||
      // Create-id pattern from makePodmanApi when the ids map was not threaded through.
      ref.startsWith(`id-${containerName}-`)
    );
  });
};

test("starts a service_healthy dependency and probes it before starting the dependent", async () => {
  // Given
  const plan = planWithDependency(dependentNames.web, true);
  const { api, requests, execCommands } = makePodmanApi(0);

  // When
  await Effect.runPromise(bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }));

  // Then
  const dbStart = requests.findIndex(
    (request) =>
      request.startsWith("POST /containers/") && request.endsWith("/start") && request.includes("db"),
  );
  const dbExec = requests.indexOf("POST /containers/lando-bring-up-order-app--db/exec");
  const webStart = requests.findIndex(
    (request) =>
      request.startsWith("POST /containers/") && request.endsWith("/start") && request.includes("web"),
  );
  expect(dbStart).toBeGreaterThanOrEqual(0);
  expect(dbExec).toBeGreaterThan(dbStart);
  expect(webStart).toBeGreaterThan(dbExec);
  expect(execCommands).toEqual([["pg_isready"]]);
});

test("continues only green edges before actual starts, preserving a running consumer on failure", async () => {
  const initial = planWithDependency(dependentNames.web, true);
  const web = initial.services[dependentNames.web];
  if (web === undefined) throw new TypeError("Missing web");
  const plan: AppPlan = makeAppPlanFixture({
    ...initial,
    services: {
      ...initial.services,
      [web.name]: makeServicePlanFixture({ ...web, environment: { CONFIG_CHANGED: "true" } }),
      [dependentNames.cache]: makeServicePlanFixture({
        ...servicePlan(dependentNames.cache),
        dependsOn: [{ service: dbName, condition: "service_healthy", required: false }],
      }),
    },
    primaryService: initial.primaryService,
  });
  const webContainer = "lando-bring-up-order-app--web";
  const dbContainer = "lando-bring-up-order-app--db";
  const cacheContainer = "lando-bring-up-order-app--cache";
  const fake = makePodmanApi(0, [webContainer, dbContainer], [], [webContainer, dbContainer]);
  const error = await Effect.runPromise(
    Effect.flip(
      bringUp(plan, {
        api: fake.api,
        ctx,
        ...supervisedExecFixtureOptions(fake.api),
        continueHealthyDependency: ({ consumer, dependency, containerId }) =>
          Effect.sync(() => {
            expect(fake.execCommands).toEqual([["pg_isready"]]);
            expect({ dependency, containerId }).toEqual({
              dependency: dbName,
              containerId: `id-${dbContainer}-original`,
            });
            return new ServiceStartError({
              providerId: ctx.providerId,
              operation: "test-continuation",
              service: consumer,
              message: "Cannot prepare the dependency.",
              remediation: "Correct the dependency and retry.",
            });
          }),
      }),
    ),
  );
  expect(error).toMatchObject({
    _tag: "ServiceStartError",
    service: web.name,
    operation: "test-continuation",
  });
  expect(fake.running.has(webContainer)).toBe(true);
  expect(fake.ids.get(webContainer)).toBe(`id-${webContainer}-original`);
  expect(requestStarted(fake.requests, dbContainer, fake.ids)).toBe(false);
  expect(fake.running.has(cacheContainer)).toBe(true);
});

test("does not continue a green edge for a kept consumer, even if the dependency started", async () => {
  const plan = planWithDependency(dependentNames.web, true);
  const webContainer = "lando-bring-up-order-app--web";
  const dbContainer = "lando-bring-up-order-app--db";
  const fake = makePodmanApi(0, [webContainer, dbContainer], [], [webContainer]);
  const applied = await Effect.runPromise(
    bringUp(plan, {
      api: fake.api,
      ctx,
      ...supervisedExecFixtureOptions(fake.api),
      continueHealthyDependency: () => Effect.die(new Error("kept consumer has no start to continue")),
    }),
  );
  expect(applied.services?.[dependentNames.web]?.action).toBe("kept");
  expect(applied.services?.[dbName]?.action).toBe("started");
  expect(fake.execCommands).toEqual([]);
});

test("aborting a running optional continuation interrupts apply before starting the consumer", async () => {
  const plan = planWithDependency(dependentNames.cache, false);
  const fake = makePodmanApi(0);
  const controller = new AbortController();
  const exit = await Effect.runPromiseExit(
    bringUp(plan, {
      api: fake.api,
      ctx,
      ...supervisedExecFixtureOptions(fake.api),
      signal: controller.signal,
      continueHealthyDependency: () =>
        Effect.sync(() => controller.abort()).pipe(Effect.andThen(Effect.never)),
    }),
  );
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(fake.running.has("lando-bring-up-order-app--cache")).toBe(false);
});

test("internal health probes work without supervision assets", async () => {
  const plan = planWithDependency(dependentNames.web, true);
  const { api, requests, execCommands } = makePodmanApi(0);

  const result = await Effect.runPromise(bringUp(plan, { api, ctx }));

  expect(result.changed).toBe(true);
  expect(execCommands).toEqual([["pg_isready"]]);
  expect(requestStarted(requests, "lando-bring-up-order-app--web")).toBe(true);
});

const healthyObservationCases: ReadonlyArray<{
  readonly scenario: string;
  readonly policy: string | undefined;
  readonly host: boolean;
  readonly terminal?: "exited" | "dead";
  readonly unavailable?: "missing" | "replaced" | "unverified";
}> = [
  { scenario: "stopped", policy: "no", host: false, terminal: "exited" },
  { scenario: "replacement", policy: "no", host: false, unavailable: "replaced" },
  { scenario: "ambiguous", policy: "no", host: false, unavailable: "unverified" },
  { scenario: "missing", policy: "no", host: false, unavailable: "missing" },
  { scenario: "wait missing", policy: "no", host: false, unavailable: "missing" },
  { scenario: "restarting", policy: "no", host: false },
  { scenario: "dead", policy: "no", host: false, terminal: "dead" },
  { scenario: "dead", policy: "always", host: false },
  { scenario: "dead", policy: undefined, host: false },
  { scenario: "dead", policy: "unknown-policy", host: false },
  { scenario: "dead", policy: "on-failure", host: false },
  { scenario: "stopped", policy: "no", host: true, terminal: "exited" },
  { scenario: "restarting", policy: "no", host: true },
];
for (const { scenario, policy, host, terminal, unavailable } of healthyObservationCases) {
  test(`the ${host ? "host" : "service"} healthy gate uses current owned identity: ${scenario}, restart=${policy}`, async () => {
    const base = planWithDependency(dependentNames.web, true);
    const db = base.services[dbName];
    if (db?.healthcheck === undefined) throw new Error("Expected database healthcheck");
    const plan = {
      ...base,
      services: {
        ...base.services,
        [dbName]: {
          ...db,
          readiness: { ...db.healthcheck, retries: 2, ...(host ? { executionTarget: "host" as const } : {}) },
        },
      },
    };
    const { api, requests, ids } = makePodmanApi(0);
    const request = api.request;
    if (request === undefined) throw new Error("Expected an inspect transport");
    let attempts = 0;
    let waits = 0;
    const dbName_ = "lando-bring-up-order-app--db";
    const dbPath = `/containers/${dbName_}/json`;
    const result = await Effect.runPromise(
      Effect.result(
        bringUp(plan, {
          ctx,
          api: {
            ...api,
            request: (input) => {
              const originalId = ids.get(dbName_);
              const started = requestStarted(requests, dbName_, ids);
              if (input.method === "POST" && input.path.endsWith("/wait") && started) {
                waits++;
                if (scenario === "wait missing") return Effect.succeed({ status: 404, body: "" });
                return Effect.succeed({ status: 200, body: terminal === "exited" ? "7" : "0" });
              }
              return request(input).pipe(
                Effect.map((response) => {
                  if (
                    (input.path !== dbPath && input.path !== `/containers/${originalId}/json`) ||
                    response.status !== 200
                  )
                    return response;
                  if (!started) return response;
                  // Post-start identity fencing and the immediate running guard need the create-id
                  // running snapshot. Mutate only once a readiness attempt (or terminal wait) samples.
                  if (attempts === 0 && waits === 0) return response;
                  if (scenario === "missing") return { status: 404, body: "" };
                  const data = JSON.parse(response.body);
                  if (scenario === "ambiguous") data.Config.Labels = {};
                  if (policy !== undefined) data.HostConfig = { RestartPolicy: { Name: policy } };
                  const replacementByName = scenario === "replacement" && input.path === dbPath;
                  if (replacementByName) data.Id = "healthy-replacement";
                  data.State =
                    replacementByName || (host && scenario === "restarting" && attempts > 1)
                      ? { Status: "running", Running: true }
                      : scenario === "restarting"
                        ? { Status: "exited", Restarting: true, Running: false }
                        : scenario === "dead"
                          ? { Status: "dead", Dead: true, Running: false, ExitCode: 0 }
                          : scenario === "stopped"
                            ? { Status: "stopped", Running: false, ExitCode: 7 }
                            : { Status: "running", Running: true };
                  return { ...response, body: JSON.stringify(data) };
                }),
              );
            },
          },
          executeReadinessAttempt: () =>
            Effect.suspend(() => {
              attempts++;
              if (terminal !== undefined && !host) return Effect.never;
              return Effect.succeed({
                exitCode: unavailable === undefined && (host || attempts > 1) ? 0 : 125,
                stdout: "",
                stderr: "",
              });
            }),
        }),
      ),
    );
    expect(waits).toBe(1);
    if (unavailable !== undefined) {
      expect(result).toMatchObject({
        failure: {
          _tag: "ServiceStartError",
          operation: DEPENDENCY_GATE_OPERATION,
          service: "web",
          details: { dependencyUnavailable: { service: "db", gate: "db:healthy", reason: unavailable } },
        },
      });
      expect(attempts).toBe(2);
      expect(requests.some((request) => /\/(logs|exec)(\?|$)/.test(request))).toBe(false);
    } else if (terminal !== undefined) {
      if (!Result.isFailure(result) || !(result.failure instanceof ServiceStartError)) {
        throw new Error(
          `Expected an exited dependency to block startup with ServiceStartError, got ${Result.isFailure(result) ? result.failure : "success"}`,
        );
      }
      expect(result.failure.operation).toBe(DEPENDENCY_GATE_OPERATION);
      expect(result.failure.details).toEqual({
        dependencyExit: {
          service: "db",
          gate: "db:healthy",
          status: terminal,
          ...(terminal === "exited" ? { exitCode: 7 } : {}),
        },
      });
      // Fast-exit evidence at post-start, the exit watcher, or a host-green veto can all
      // settle the gate; readiness attempts are therefore 0 or 1.
      expect(attempts).toBeLessThanOrEqual(1);
    } else {
      expect(Result.isSuccess(result)).toBe(true);
      expect(attempts).toBe(2);
      expect(requestStarted(requests, "lando-bring-up-order-app--web")).toBe(true);
    }
  });
}

test("selected apply accepts a fast exit-0 job identified by the full completion plan", async () => {
  const original = planWithDependency(dependentNames.web, true);
  const dependent = original.services[dependentNames.web];
  const db = original.services[dbName];
  if (dependent === undefined || db === undefined) throw new TypeError("Expected services");
  const full = {
    ...original,
    services: {
      [dbName]: db,
      [dependentNames.web]: {
        ...dependent,
        dependsOn: [
          { service: dbName, condition: "service_completed_successfully" as const, required: true },
        ],
      },
    },
  };
  const selected = { ...full, services: { [dbName]: db } };
  const fake = makePodmanApi(0);
  const request = fake.api.request;
  if (request === undefined) throw new TypeError("Expected request transport");
  let started = false;
  const api: PodmanApiClient = {
    ...fake.api,
    request: (input) =>
      request(input).pipe(
        Effect.map((response) => {
          if (input.path.endsWith("/start")) started = true;
          if (!(started && input.path.endsWith("/json") && response.status === 200)) return response;
          const original = JSON.parse(response.body) as Record<string, unknown>;
          return {
            ...response,
            body: JSON.stringify({
              ...original,
              State: { Running: false, Status: "exited", ExitCode: 0 },
            }),
          };
        }),
      ),
  };
  const result = await Effect.runPromise(
    bringUp(selected, { api, ctx, ...supervisedExecFixtureOptions(api), completionPlan: full }),
  );
  expect(result.changed).toBe(true);
  expect(fake.requests.some((path) => path.endsWith("/stop"))).toBe(false);
});

for (const scenario of ["completed", "dead", "replacement"] as const) {
  test(`a zero wait result only opens the completion gate for the same exited container: ${scenario}`, async () => {
    const base = planWithDependency(dependentNames.web, true);
    const web = base.services[dependentNames.web];
    if (web === undefined) throw new Error("Expected dependent service");
    const plan = {
      ...base,
      services: {
        ...base.services,
        [web.name]: {
          ...web,
          dependsOn: [
            { service: dbName, condition: "service_completed_successfully" as const, required: true },
          ],
        },
      },
    };
    const fake = makePodmanApi(0);
    const request = fake.api.request;
    if (request === undefined) throw new Error("Expected request transport");
    const name = "lando-bring-up-order-app--db";
    let waitedFor: string | undefined;
    const result = await Effect.runPromise(
      Effect.result(
        bringUp(plan, {
          ctx,
          api: {
            ...fake.api,
            request: (input) => {
              if (input.path.endsWith("/wait")) {
                waitedFor = input.path.split("/").at(-2);
                return Effect.succeed({ status: 200, body: "0" });
              }
              return request(input).pipe(
                Effect.map((response) => {
                  if (waitedFor === undefined || input.path !== `/containers/${name}/json`) return response;
                  const original = JSON.parse(response.body);
                  return {
                    ...response,
                    body: JSON.stringify({
                      ...original,
                      ...(scenario === "replacement" ? { Id: "replacement" } : {}),
                      State: { Running: false, Status: scenario === "dead" ? "dead" : "exited", ExitCode: 0 },
                    }),
                  };
                }),
              );
            },
          },
        }),
      ),
    );
    expect(waitedFor).toBe(fake.ids.get(name));
    expect(Result.isSuccess(result)).toBe(scenario === "completed");
    expect(requestStarted(fake.requests, "lando-bring-up-order-app--web", fake.ids)).toBe(
      scenario === "completed",
    );
  });
}

for (const rerun of [0, 1] as const) {
  test(`a kept job container that stop left exited runs again before its completion gate opens: exit ${rerun}`, async () => {
    // Given the job container a stop kept, still showing its previous run's successful exit
    const base = planWithDependency(dependentNames.web, true);
    const web = base.services[dependentNames.web];
    if (web === undefined) throw new Error("Expected dependent service");
    const plan = {
      ...base,
      services: {
        ...base.services,
        [web.name]: {
          ...web,
          dependsOn: [
            { service: dbName, condition: "service_completed_successfully" as const, required: true },
          ],
        },
      },
    };
    const name = "lando-bring-up-order-app--db";
    const fake = makePodmanApi(0, [name]);
    const request = fake.api.request;
    if (request === undefined) throw new Error("Expected request transport");
    const keptId = fake.ids.get(name);
    let exitCode = 0;
    let started = false;
    let waitedFor: string | undefined;
    // When start brings it up again and this run exits with `rerun`
    const result = await Effect.runPromise(
      Effect.result(
        bringUp(plan, {
          ctx,
          api: {
            ...fake.api,
            request: (input) => {
              if (input.path.endsWith("/wait")) {
                waitedFor = input.path.split("/").at(-2);
                exitCode = rerun;
                return Effect.succeed({ status: 200, body: String(rerun) });
              }
              if (input.path === `/containers/${keptId}/start` || input.path === `/containers/${name}/start`)
                started = true;
              return request(input).pipe(
                Effect.map((response) => {
                  if (input.path !== `/containers/${name}/json` || response.status !== 200) return response;
                  return {
                    ...response,
                    body: JSON.stringify({
                      ...JSON.parse(response.body),
                      State:
                        started && waitedFor === undefined
                          ? { Running: true, Status: "running" }
                          : { Running: false, Status: "exited", ExitCode: exitCode },
                    }),
                  };
                }),
              );
            },
          },
        }),
      ),
    );
    // Then the kept container is started in place and the gate follows only this run's exit
    expect(started).toBe(true);
    expect(fake.requests.some((path) => path === `POST /containers/create?name=${name}`)).toBe(false);
    expect(waitedFor).toBe(keptId);
    expect(Result.isSuccess(result)).toBe(rerun === 0);
    expect(requestStarted(fake.requests, "lando-bring-up-order-app--web", fake.ids)).toBe(rerun === 0);
  });
}

test("a slow inspect after a completed wait still opens the completion gate", async () => {
  const base = planWithDependency(dependentNames.web, true);
  const web = base.services[dependentNames.web];
  if (web === undefined) throw new Error("Expected dependent service");
  const plan = {
    ...base,
    services: {
      ...base.services,
      [web.name]: {
        ...web,
        dependsOn: [
          { service: dbName, condition: "service_completed_successfully" as const, required: true },
        ],
      },
    },
  };
  const fake = makePodmanApi(0);
  const request = fake.api.request;
  if (request === undefined) throw new Error("Expected request transport");
  const name = "lando-bring-up-order-app--db";
  let waited = false;
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          bringUp(plan, {
            ctx,
            api: {
              ...fake.api,
              request: (input) => {
                if (input.path.endsWith("/wait")) {
                  waited = true;
                  return Effect.succeed({ status: 200, body: "0" });
                }
                const response = request(input).pipe(
                  Effect.map((answer) =>
                    waited && input.path === `/containers/${name}/json`
                      ? {
                          ...answer,
                          body: JSON.stringify({
                            ...JSON.parse(answer.body),
                            State: { Running: false, Status: "exited", ExitCode: 0 },
                          }),
                        }
                      : answer,
                  ),
                );
                return waited && input.path === `/containers/${name}/json`
                  ? Effect.delay(response, "5 seconds")
                  : response;
              },
            },
          }),
        ),
      );
      yield* TestClock.adjust("10 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(waited).toBe(true);
  expect(Result.isSuccess(result)).toBe(true);
  expect(requestStarted(fake.requests, "lando-bring-up-order-app--web", fake.ids)).toBe(true);
});

test.each([
  { parked: false, state: { Running: false, Status: "exited", ExitCode: 7 }, accepted: true },
  { parked: true, state: { Running: false, Status: "exited", ExitCode: 7 }, accepted: false },
  { parked: false, state: { Running: false, Status: "restarting", Restarting: true }, accepted: true },
  { parked: true, state: { Running: false, Status: "restarting", Restarting: true }, accepted: false },
])(
  "apply accepts a worker it finds $state.Status as restarting only when it is not parked (parked=$parked)",
  async ({ parked, state, accepted }) => {
    const worker = {
      ...servicePlan(dbName),
      extensions: { compose: { restart: "unless-stopped" } },
      ...(parked ? { parked: true as const } : {}),
    };
    const plan = { ...planWithDependency(dependentNames.web, true), services: { [dbName]: worker } };
    const fake = makePodmanApi(0);
    const request = fake.api.request;
    if (request === undefined) throw new TypeError("Expected request transport");
    let started = false;
    const api: PodmanApiClient = {
      ...fake.api,
      request: (input) =>
        request(input).pipe(
          Effect.map((response) => {
            if (input.path.endsWith("/start")) started = true;
            if (!(started && input.path.endsWith("/json") && response.status === 200)) return response;
            const original = JSON.parse(response.body) as Record<string, unknown>;
            return {
              ...response,
              body: JSON.stringify({
                ...original,
                State: state,
              }),
            };
          }),
        ),
    };
    const result = await Effect.runPromise(
      Effect.result(bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) })),
    );
    expect(Result.isSuccess(result)).toBe(accepted);
    if (Result.isFailure(result))
      expect(result.failure).toMatchObject({ _tag: "ServiceStartError", service: dbName });
    expect(fake.requests.some((path) => path.endsWith("/stop"))).toBe(false);
  },
);

test("retains a pre-existing stopped container when a required gate fails", async () => {
  // Given
  const plan = planWithDependency(dependentNames.web, true);
  const db = "lando-bring-up-order-app--db";
  const { api, requests, ids } = makePodmanApi(1, [db]);
  const dbId = ids.get(db);

  // When
  await Effect.runPromise(
    bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }).pipe(Effect.flip),
  );

  // Then: no compensation stop/delete; native identity stays put for retry.
  expect(ids.get(db)).toBe(dbId);
  expect(requests.filter((request) => request.endsWith("/stop"))).toEqual([]);
  expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
});

test.each([
  { kind: "user", logs: "lando logs -s db", retry: "lando start" },
  { kind: "global", logs: "lando global:logs -s db", retry: "lando global:start" },
  {
    kind: "scratch",
    logs: "lando scratch:logs bring-up-order-app -s db",
    retry: "retry the scratch command",
  },
] as const)("healthy-gate remediation names the dependency for $kind apps", async ({ kind, logs, retry }) => {
  // Given: a required healthy gate whose dependency never becomes healthy.
  const base = planWithDependency(dependentNames.web, true);
  const plan: AppPlan = makeAppPlanFixture({
    ...base,
    ...(kind === "global" ? { id: AppId.make("global") } : {}),
    ...(kind === "scratch" ? { extensions: { "@lando/core/scratch": { id: "bring-up-order-app" } } } : {}),
    primaryService: base.primaryService,
  });
  const { api } = makePodmanApi(1, [], [], [], plan);

  // When
  const error = await Effect.runPromise(bringUp(plan, { api, ctx }).pipe(Effect.flip));

  // Then: the remediation points at the failing dependency and the app kind's retry.
  expect(error).toMatchObject({ _tag: "ServiceStartError", service: "web" });
  expect(error.remediation).toStartWith(`Run \`${logs}\` to diagnose dependency db`);
  expect(error.remediation).toContain(retry);
  if (kind !== "user") expect(error.remediation).not.toContain("`lando start`");
});

test("fails with ServiceStartError naming the unmet gate and retains started containers", async () => {
  // Given
  const plan = planWithDependency(dependentNames.web, true);
  const { api, requests } = makePodmanApi(1);

  // When
  const error = await Effect.runPromise(
    bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }).pipe(Effect.flip),
  );

  // Then
  expect(error).toMatchObject({ _tag: "ServiceStartError", service: "web" });
  expect(error.message).toContain("db:healthy");
  expect(requestStarted(requests, "lando-bring-up-order-app--web")).toBe(false);
  expect(requestStarted(requests, "lando-bring-up-order-app--db")).toBe(true);
  expect(requests.filter((request) => request.endsWith("/stop"))).toEqual([]);
  expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
});

test("succeeds without rolling back when only an optional gate fails", async () => {
  // Given
  const plan = planWithDependency(dependentNames.cache, false);
  const { api, requests } = makePodmanApi(1);

  // When
  const result = await Effect.runPromise(bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }));

  // Then
  expect(result.changed).toBe(true);
  expect(requestStarted(requests, "lando-bring-up-order-app--cache")).toBe(true);
  expect(requests.filter((request) => request.endsWith("/stop"))).toHaveLength(0);
  expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toHaveLength(0);
});

test("optional start failure retains the failed dependency and preserves unrelated started services", async () => {
  // Given
  const base = planWithDependency(dependentNames.cache, false);
  const apiService = servicePlan(ServiceName.make("api"));
  const plan = { ...base, services: { api: apiService, ...base.services } };
  const apiName = "lando-bring-up-order-app--api";
  const db = "lando-bring-up-order-app--db";
  const { api, requests, ids } = makePodmanApi(0, [], [db]);

  // When
  await Effect.runPromise(bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }));

  // Then: optional failure is tolerated; nothing is compensated away.
  expect(requestStarted(requests, apiName, ids)).toBe(true);
  // Optional db start failure: gated identity start uses the create id when present.
  expect(requestStarted(requests, db, ids)).toBe(true);
  expect(ids.has(db)).toBe(true);
  expect(requests.filter((request) => request.endsWith("/stop"))).toEqual([]);
  expect(requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
  expect(requestStarted(requests, "lando-bring-up-order-app--cache", ids)).toBe(true);
  expect(requests.some((request) => request.startsWith("DELETE /networks/"))).toBe(false);
});

test("interrupts an aborted optional dependency instead of starting its dependent", async () => {
  // Given
  const plan = planWithDependency(dependentNames.cache, false);
  const { api, requests } = makePodmanApi(0);
  const controller = new AbortController();
  controller.abort();

  // When
  const exit = await Effect.runPromiseExit(
    bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api), signal: controller.signal }),
  );

  // Then
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  else throw new TypeError("aborted Podman bringUp unexpectedly succeeded");
  expect(requestStarted(requests, "lando-bring-up-order-app--cache")).toBe(false);
});

test("unchanged container ID across failed B then retry", async () => {
  // Given two independent services; B fails on the first attempt on the same fake daemon.
  const apiSvc = servicePlan(ServiceName.make("api"));
  const webSvc = servicePlan(dependentNames.web);
  const plan: AppPlan = makeExecutableAppPlanFixture({
    id: appId,
    name: "Bring Up Order App",
    slug: "bring-up-order-app",
    root: AbsolutePath.make("/tmp/bring-up-order-app"),
    provider: providerId,
    services: { [apiSvc.name]: apiSvc, [webSvc.name]: webSvc },
    primaryService: undefined,
  });
  const apiName = "lando-bring-up-order-app--api";
  const webName = "lando-bring-up-order-app--web";
  const fake = makePodmanApi(0, [], [webName]);
  await Effect.runPromise(
    bringUp(plan, { api: fake.api, ctx, ...supervisedExecFixtureOptions(fake.api) }).pipe(Effect.flip),
  );
  const apiIdAfterFail = fake.ids.get(apiName);
  const webIdAfterFail = fake.ids.get(webName);
  if (apiIdAfterFail === undefined || webIdAfterFail === undefined) {
    throw new TypeError("expected generation-unique A/B ids after failed attempt");
  }
  expect(apiIdAfterFail).not.toBe(webIdAfterFail);
  expect(fake.requests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);

  // When: clear the injected start fault and retry on the same daemon state.
  fake.failedStartNames.delete(webName);
  const requestsBeforeRetry = fake.requests.length;
  await Effect.runPromise(
    bringUp(plan, { api: fake.api, ctx, ...supervisedExecFixtureOptions(fake.api), reconcile: false }),
  );
  const retryRequests = fake.requests.slice(requestsBeforeRetry);

  // Then: A and B keep their generation-unique identities; neither is recreated.
  expect(fake.ids.get(apiName)).toBe(apiIdAfterFail);
  expect(fake.ids.get(webName)).toBe(webIdAfterFail);
  expect(retryRequests.some((request) => request.includes("/containers/create"))).toBe(false);
  expect(retryRequests.filter((request) => request.startsWith("DELETE /containers/"))).toEqual([]);
  expect(requestStarted(retryRequests, webName, fake.ids)).toBe(true);
});

test("corrected config recreates ONLY B", async () => {
  // Given A starts and B fails start under the original create-config on one fake daemon.
  const apiSvc = servicePlan(ServiceName.make("api"));
  const webSvc = servicePlan(dependentNames.web);
  const plan: AppPlan = makeExecutableAppPlanFixture({
    id: appId,
    name: "Bring Up Order App",
    slug: "bring-up-order-app",
    root: AbsolutePath.make("/tmp/bring-up-order-app"),
    provider: providerId,
    services: { [apiSvc.name]: apiSvc, [webSvc.name]: webSvc },
    primaryService: undefined,
  });
  const apiName = "lando-bring-up-order-app--api";
  const webName = "lando-bring-up-order-app--web";
  const fake = makePodmanApi(0, [], [webName]);
  await Effect.runPromise(
    bringUp(plan, { api: fake.api, ctx, ...supervisedExecFixtureOptions(fake.api) }).pipe(Effect.flip),
  );
  const apiId = fake.ids.get(apiName);
  const webId = fake.ids.get(webName);
  if (apiId === undefined || webId === undefined) {
    throw new TypeError("expected generation-unique A/B ids after failed B start");
  }

  // When: correct B environment/command, clear the injected start fault, retry same fake.
  const correctedWeb = { ...webSvc, environment: { FIXED: "yes" }, command: ["sleep", "infinity"] };
  const corrected: AppPlan = makeAppPlanFixture({
    ...plan,
    services: { [apiSvc.name]: apiSvc, [correctedWeb.name]: correctedWeb },
    primaryService: plan.primaryService,
  });
  fake.failedStartNames.delete(webName);
  const requestsBeforeRetry = fake.requests.length;
  await Effect.runPromise(
    bringUp(corrected, { api: fake.api, ctx, ...supervisedExecFixtureOptions(fake.api), reconcile: false }),
  );
  const retryRequests = fake.requests.slice(requestsBeforeRetry);

  // Then: only B is stopped/removed/recreated; A identity is unchanged.
  const webIdAfter = fake.ids.get(webName);
  if (webIdAfter === undefined) throw new TypeError("expected recreated B id");
  expect(fake.ids.get(apiName)).toBe(apiId);
  expect(webIdAfter).not.toBe(webId);
  expect(
    retryRequests.some((request) => request.startsWith("DELETE /containers/") && request.includes(webId)),
  ).toBe(true);
  expect(
    retryRequests.some((request) => request.includes("/containers/create") && request.includes(webName)),
  ).toBe(true);
  expect(
    retryRequests.some((request) => request.includes("/containers/create") && request.includes(apiName)),
  ).toBe(false);
  expect(
    retryRequests.filter((request) => request.startsWith("DELETE /containers/") && request.includes(apiId)),
  ).toEqual([]);
});

test("gated start uses the 201 create id and never starts by planned name", async () => {
  const plan = planWithDependency(dependentNames.web, true);
  const { api, requests, ids } = makePodmanApi(0);
  await Effect.runPromise(bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }));
  const db = "lando-bring-up-order-app--db";
  const web = "lando-bring-up-order-app--web";
  const dbId = ids.get(db);
  if (dbId === undefined) throw new TypeError("expected create ids");
  // db is gated by web's healthy edge — start by create id only.
  expect(requests).toContain(`POST /containers/${dbId}/start`);
  expect(requests).not.toContain(`POST /containers/${db}/start`);
  // web has no gated dependents — still starts by planned name.
  expect(requests).toContain(`POST /containers/${web}/start`);
  expect(requests).not.toContain(`POST /containers/${ids.get(web)}/start`);
});

test("409 create adopts only after an ownership read of the planned name", async () => {
  const plan = planWithDependency(dependentNames.web, true);
  const db = "lando-bring-up-order-app--db";
  const dbId = "id-db-owned-409";
  const dbLabels = commonContainerLabels(plan, plan.services[dbName] ?? servicePlan(dbName));
  const webLabels = commonContainerLabels(
    plan,
    plan.services[dependentNames.web] ?? servicePlan(dependentNames.web),
  );
  // Empty at first inspect; create 409 races in an owned container the ownership read adopts.
  const containers = new Set<string>();
  const running = new Set<string>();
  const ids = new Map<string, string>();
  const labelsFor = (name: string) => (name.endsWith("-db") ? dbLabels : webLabels);
  const calls: string[] = [];
  const resolveName = (ref: string | undefined): string | undefined => {
    if (ref === undefined) return undefined;
    if (containers.has(ref)) return ref;
    for (const [name, id] of ids) if (id === ref) return name;
    return ref;
  };
  const conflictApi: PodmanApiClient = {
    info: Effect.succeed({ host: { arch: "x64" }, version: { Version: "6.0.0" } }),
    ping: Effect.succeed(undefined),
    request: (input) => {
      calls.push(`${input.method} ${input.path}`);
      const waitMatch = input.path.match(/\/containers\/([^/?]+)\/wait$/u);
      if (input.method === "POST" && waitMatch !== null) {
        const waitName = resolveName(waitMatch[1]);
        if (waitName !== undefined && running.has(waitName)) return Effect.never;
        return Effect.succeed({ status: 200, body: "0" });
      }
      return Effect.sync(() => {
        if (input.method === "GET" && input.path.startsWith("/containers/json?")) {
          return { status: 200, body: "[]" };
        }
        if (input.method === "GET" && input.path.startsWith("/networks/")) {
          const networkName = decodeURIComponent(input.path.slice("/networks/".length));
          return { status: 200, body: JSON.stringify(ownedNetworkInspection(plan, networkName)) };
        }
        const match = input.path.match(/^\/containers\/([^/?]+)/u);
        const name = resolveName(match?.[1]);
        if (input.method === "GET" && input.path.endsWith("/json") && name !== undefined) {
          return containers.has(name)
            ? {
                status: 200,
                body: JSON.stringify({
                  Id: ids.get(name),
                  Config: { Labels: labelsFor(name) },
                  State: { Running: running.has(name), Status: running.has(name) ? "running" : "created" },
                }),
              }
            : { status: 404, body: "{}" };
        }
        if (input.method === "POST" && input.path.startsWith("/containers/create?name=")) {
          const created = input.path.slice("/containers/create?name=".length);
          if (created === db) {
            containers.add(db);
            ids.set(db, dbId);
            // 409 with no Id — gated identity must come from the ownership read.
            return { status: 409, body: '{"message":"already exists"}' };
          }
          containers.add(created);
          const id = `id-${created}-ok`;
          ids.set(created, id);
          return { status: 201, body: JSON.stringify({ Id: id }) };
        }
        if (input.method === "POST" && input.path.endsWith("/start") && name !== undefined) {
          running.add(name);
          return { status: 204, body: "" };
        }
        if (input.method === "POST" && input.path.endsWith("/exec")) {
          return { status: 201, body: '{"Id":"health-exec"}' };
        }
        if (input.method === "GET" && input.path === "/exec/health-exec/json") {
          return { status: 200, body: JSON.stringify({ ExitCode: 0 }) };
        }
        return { status: 204, body: "" };
      });
    },
    stream: () => Stream.empty,
  };
  installSupervisedExecFixture(conflictApi);
  await Effect.runPromise(
    bringUp(plan, { api: conflictApi, ctx, ...supervisedExecFixtureOptions(conflictApi) }),
  );
  const createIdx = calls.indexOf(`POST /containers/create?name=${db}`);
  const ownershipAfterCreate = calls
    .map((call, index) => ({ call, index }))
    .filter(({ call, index }) => call === `GET /containers/${db}/json` && index > createIdx);
  const startIdx = calls.indexOf(`POST /containers/${dbId}/start`);
  expect(createIdx).toBeGreaterThanOrEqual(0);
  expect(ownershipAfterCreate.length).toBeGreaterThan(0);
  expect(ownershipAfterCreate[0]?.index).toBeLessThan(startIdx);
  expect(startIdx).toBeGreaterThan(createIdx);
  expect(calls).not.toContain(`POST /containers/${db}/start`);
});

test("post-start name inspect that resolves to a different owned id fails the start", async () => {
  const plan = planWithDependency(dependentNames.web, true);
  const fake = makePodmanApi(0);
  const request = fake.api.request;
  if (request === undefined) throw new TypeError("Expected request transport");
  const db = "lando-bring-up-order-app--db";
  let started = false;
  const api: PodmanApiClient = {
    ...fake.api,
    request: (input) =>
      request(input).pipe(
        Effect.map((response) => {
          if (input.path.endsWith("/start")) started = true;
          if (!(started && input.path === `/containers/${db}/json` && response.status === 200))
            return response;
          const original = JSON.parse(response.body) as Record<string, unknown>;
          return {
            ...response,
            body: JSON.stringify({ ...original, Id: "same-owner-replacement" }),
          };
        }),
      ),
  };
  const error = await Effect.runPromise(Effect.flip(bringUp(plan, { api, ctx })));
  expect(error).toMatchObject({
    _tag: "ServiceStartError",
    service: "web",
    details: { dependencyUnavailable: { service: "db", gate: "db:healthy", reason: "replaced" } },
  });
  expect(fake.requests.some((path) => path.endsWith("/wait"))).toBe(false);
  expect(requestStarted(fake.requests, "lando-bring-up-order-app--web", fake.ids)).toBe(false);
});

test("fast nonzero oneshot exit returns startFailure evidence without post-start", async () => {
  const base = planWithDependency(dependentNames.web, true);
  const web = base.services[dependentNames.web];
  const dbSvc = base.services[dbName];
  if (web === undefined || dbSvc === undefined) throw new TypeError("Expected services");
  const plan = {
    ...base,
    services: {
      [dbName]: dbSvc,
      [web.name]: {
        ...web,
        dependsOn: [
          { service: dbName, condition: "service_completed_successfully" as const, required: true },
        ],
      },
    },
  };
  const fake = makePodmanApi(0);
  const request = fake.api.request;
  if (request === undefined) throw new TypeError("Expected request transport");
  const events: string[] = [];
  let started = false;
  const api: PodmanApiClient = {
    ...fake.api,
    request: (input) =>
      request(input).pipe(
        Effect.map((response) => {
          if (input.path.endsWith("/start")) started = true;
          if (!(started && input.path.endsWith("/json") && response.status === 200)) return response;
          const name = "lando-bring-up-order-app--db";
          const original = JSON.parse(response.body) as Record<string, unknown>;
          const id = fake.ids.get(name);
          // Only flip the dependency oneshot; leave the dependent alone if it ever starts.
          if (original.Id !== id && input.path !== `/containers/${name}/json`) return response;
          return {
            ...response,
            body: JSON.stringify({
              ...original,
              State: { Running: false, Status: "exited", ExitCode: 7 },
            }),
          };
        }),
      ),
  };
  await Effect.runPromise(
    Effect.flip(
      bringUp(plan, {
        api,
        ctx,
        eventService: {
          publish: (event) =>
            Effect.sync(() => {
              const named = event as { readonly eventName?: string; readonly serviceName?: string };
              events.push(`${named.eventName ?? event._tag}:${String(named.serviceName ?? "")}`);
            }),
        },
      }),
    ),
  );
  const db = "lando-bring-up-order-app--db";
  const dbId = fake.ids.get(db);
  if (dbId === undefined) throw new TypeError("expected db id");
  expect(fake.requests).toContain(`POST /containers/${dbId}/start`);
  expect(events).toContain("pre-service-start:db");
  // Failure path must not publish post-service-start for the oneshot.
  expect(events).not.toContain("post-service-start:db");
});

test("bind recovery swaps the start identity to the replacement create id", async () => {
  const base = planWithDependency(dependentNames.web, true);
  const db = base.services[dbName];
  if (db === undefined) throw new TypeError("expected db");
  const plan = {
    ...base,
    services: {
      ...base.services,
      [dbName]: {
        ...db,
        endpoints: [
          {
            kind: "published" as const,
            protocol: "tcp" as const,
            port: 5432,
            primary: true,
            publication: { hostIp: "127.0.0.1" },
          },
        ],
      },
    },
  };
  const fake = makePodmanApi(0);
  const request = fake.api.request;
  if (request === undefined) throw new TypeError("expected request");
  const dbName_ = "lando-bring-up-order-app--db";
  let startAttempts = 0;
  const startRefs: string[] = [];
  const createIds: string[] = [];
  const api: PodmanApiClient = {
    ...fake.api,
    request: (input) => {
      if (input.method === "POST" && input.path.startsWith("/containers/create?name=")) {
        return request(input).pipe(
          Effect.tap((response) =>
            Effect.sync(() => {
              if (response.status === 201) {
                try {
                  const id = (JSON.parse(response.body) as { Id?: string }).Id;
                  if (typeof id === "string") createIds.push(id);
                } catch {
                  /* ignore */
                }
              }
            }),
          ),
        );
      }
      if (input.method === "POST" && input.path.endsWith("/start")) {
        const ref = input.path.slice("POST /containers/".length, -"/start".length);
        // path is /containers/REF/start — extract from full path
        const match = input.path.match(/^\/containers\/([^/]+)\/start$/u);
        const idOrName = match?.[1] ?? ref;
        startRefs.push(idOrName);
        startAttempts += 1;
        if (startAttempts === 1 && idOrName.startsWith("id-") && idOrName.includes("db")) {
          return Effect.succeed({
            status: 500,
            body: '{"message":"driver failed programming external connectivity: address already in use"}',
          });
        }
      }
      return request(input);
    },
  };
  await Effect.runPromise(bringUp(plan, { api, ctx, ...supervisedExecFixtureOptions(api) }));
  expect(createIds.length).toBeGreaterThanOrEqual(2);
  const firstId = createIds[0];
  const recoveredId = createIds[1];
  if (firstId === undefined || recoveredId === undefined) throw new TypeError("expected two create ids");
  expect(firstId).not.toBe(recoveredId);
  expect(startRefs[0]).toBe(firstId);
  expect(startRefs).toContain(recoveredId);
  // Gated start never falls back to the planned name after recovery.
  expect(startRefs).not.toContain(dbName_);
});

test("a filtered apply leaves an unselected container's real ID untouched", async () => {
  const web = servicePlan(dependentNames.web);
  const db = servicePlan(dbName);
  const fullPlan: AppPlan = makeExecutableAppPlanFixture({
    id: appId,
    name: "Bring Up Order App",
    slug: "bring-up-order-app",
    root: AbsolutePath.make("/tmp/bring-up-order-app"),
    provider: providerId,
    services: { [web.name]: web, [db.name]: db },
    primaryService: undefined,
  });
  const dbContainer = "lando-bring-up-order-app--db";
  const webContainer = "lando-bring-up-order-app--web";
  const { api, requests, ids } = makePodmanApi(
    0,
    [dbContainer, webContainer],
    [],
    [dbContainer, webContainer],
  );
  const dbId = ids.get(dbContainer);

  await Effect.runPromise(
    bringUp(
      { ...fullPlan, services: { [web.name]: web } },
      { api, ctx, ...supervisedExecFixtureOptions(api), reconcile: false },
    ),
  );

  expect(dbId).toBe(`id-${dbContainer}-original`);
  expect(ids.get(dbContainer)).toBe(dbId);
  expect(ids.get(webContainer)).toBe(`id-${webContainer}-original`);
  expect(requests.filter((request) => request.includes(dbContainer))).toEqual([]);
  expect(requests.some((request) => request.startsWith(`DELETE /containers/${dbContainer}`))).toBe(false);
  expect(
    requests.some((request) => request.includes("/containers/create") && request.includes(dbContainer)),
  ).toBe(false);
});

const unselectedDependencyCase = (
  condition: "service_healthy" | "service_started",
  required: boolean,
): { readonly full: AppPlan; readonly selected: AppPlan } => {
  const full = planWithDependency(dependentNames.web, required);
  const web = full.services[dependentNames.web];
  if (web === undefined) throw new TypeError("Expected web");
  const consumer = { ...web, dependsOn: [{ service: dbName, condition, required }] };
  return {
    full: { ...full, services: { ...full.services, [web.name]: consumer } },
    selected: { ...full, services: { [web.name]: consumer } },
  };
};

/** Requests that would start, stop, restart, create, or remove `container`. */
const lifecycleRequests = (requests: ReadonlyArray<string>, container: string, id: string | undefined) =>
  requests.filter((request) => {
    const ref = (request.match(/^(?:POST|DELETE) \/containers\/([^/?]+)/u) ?? [])[1];
    return (
      ((ref === container || (id !== undefined && ref === id)) &&
        !request.endsWith("/exec") &&
        !request.endsWith("/wait")) ||
      request.includes(`/containers/create?name=${container}`)
    );
  });

const selectedWeb = "lando-bring-up-order-app--web";
const unselectedDb = "lando-bring-up-order-app--db";

test.each([false, true])(
  "a selected consumer probes a dependency without touching it (earlier apply: %p)",
  async (earlier) => {
    // Given: only web is applied; db is running outside the selection and healthy.
    const { full, selected } = unselectedDependencyCase("service_healthy", true);
    const fake = makePodmanApi(0, [unselectedDb], [], [unselectedDb]);
    const dbId = fake.ids.get(unselectedDb);
    const continued: string[] = [];

    // When
    await Effect.runPromise(
      bringUp(selected, {
        api: fake.api,
        ctx,
        ...supervisedExecFixtureOptions(fake.api),
        completionPlan: full,
        ...(earlier ? { activationServices: [dbName, dependentNames.web] } : {}),
        continueHealthyDependency: ({ containerId }) =>
          Effect.sync(() => {
            continued.push(containerId);
            return undefined;
          }),
      }),
    );

    // Then: db was probed before web started, and db itself was never started, stopped, or replaced.
    const dbExec = fake.requests.indexOf(`POST /containers/${unselectedDb}/exec`);
    const webStart = fake.requests.findIndex(
      (request) =>
        request.startsWith("POST /containers/") && request.endsWith("/start") && request.includes("web"),
    );
    expect(fake.execCommands).toEqual([["pg_isready"]]);
    expect(continued).toEqual(earlier ? [`id-${unselectedDb}-original`] : []);
    expect(dbExec).toBeGreaterThanOrEqual(0);
    expect(webStart).toBeGreaterThan(dbExec);
    expect(lifecycleRequests(fake.requests, unselectedDb, dbId)).toEqual([]);
    expect(fake.ids.get(unselectedDb)).toBe(dbId);
  },
);

test.each(["exited", "missing", "restarting"])(
  "an earlier healthy dependency is %s before admission",
  async (state) => {
    const { full, selected } = unselectedDependencyCase("service_healthy", true);
    const fake = makePodmanApi(0, state === "missing" ? [] : [unselectedDb]);
    const request = fake.api.request;
    if (!request) throw new TypeError("Expected request transport");
    const api = {
      ...fake.api,
      request: (input: EngineHttpRequest) =>
        request(input).pipe(
          Effect.map((response) => {
            if (response.status !== 200 || input.path !== `/containers/${unselectedDb}/json`) return response;
            if (state === "restarting") fake.running.add(unselectedDb);
            return {
              ...response,
              body: JSON.stringify({
                ...JSON.parse(response.body),
                HostConfig: { RestartPolicy: { Name: "no" } },
                State: { Running: false, Status: state, Restarting: state === "restarting", ExitCode: 7 },
              }),
            };
          }),
        ),
    };
    const result = await Effect.runPromise(
      Effect.result(
        bringUp(selected, {
          api,
          ctx,
          ...supervisedExecFixtureOptions(api),
          completionPlan: full,
          activationServices: [dbName, dependentNames.web],
        }),
      ),
    );
    expect(lifecycleRequests(fake.requests, unselectedDb, fake.ids.get(unselectedDb))).toEqual([]);
    if (state === "restarting") {
      expect(result._tag).toBe("Success");
      expect(fake.execCommands).toEqual([["pg_isready"]]);
      return;
    }
    if (Result.isSuccess(result)) throw new TypeError("Expected failed gate");
    expect(result.failure).toMatchObject({
      _tag: "ServiceStartError",
      service: "web",
      details:
        state === "missing"
          ? { dependencyUnavailable: { service: "db", reason: "missing" } }
          : { dependencyExit: { service: "db", status: "exited", exitCode: 7 } },
    });
    expect(result.failure.remediation).toContain("lando logs -s db");
  },
);

test("a selected consumer is blocked by an unhealthy running unselected dependency", async () => {
  // Given
  const { full, selected } = unselectedDependencyCase("service_healthy", true);
  const fake = makePodmanApi(1, [unselectedDb], [], [unselectedDb]);
  const dbId = fake.ids.get(unselectedDb);

  // When
  const error = await Effect.runPromise(
    Effect.flip(
      bringUp(selected, {
        api: fake.api,
        ctx,
        ...supervisedExecFixtureOptions(fake.api),
        completionPlan: full,
      }),
    ),
  );

  // Then: the same gate diagnostics as a scheduled dependency, and db stays as it was.
  expect(error).toMatchObject({ _tag: "ServiceStartError", service: "web" });
  expect(error.message).toContain("dependency gate db:healthy was not satisfied");
  expect(error.remediation).toContain("lando logs -s db");
  expect(fake.execCommands).toEqual([["pg_isready"]]);
  expect(requestStarted(fake.requests, selectedWeb, fake.ids)).toBe(false);
  expect(lifecycleRequests(fake.requests, unselectedDb, dbId)).toEqual([]);
  expect(fake.running.has(unselectedDb)).toBe(true);
});

test.each([
  { condition: "service_healthy", db: "stopped" },
  { condition: "service_healthy", db: "absent" },
  { condition: "service_started", db: "stopped" },
] as const)(
  "a required $condition edge to a $db unselected dependency blocks the consumer and names lando start -s",
  async ({ condition, db }) => {
    // Given
    const { full, selected } = unselectedDependencyCase(condition, true);
    const fake = makePodmanApi(0, db === "stopped" ? [unselectedDb] : []);
    const dbId = fake.ids.get(unselectedDb);

    // When
    const error = await Effect.runPromise(
      Effect.flip(
        bringUp(selected, {
          api: fake.api,
          ctx,
          ...supervisedExecFixtureOptions(fake.api),
          completionPlan: full,
        }),
      ),
    );

    // Then
    expect(error).toMatchObject({
      _tag: "ServiceStartError",
      service: "web",
      details: {
        dependencyStopped: {
          service: "db",
          gate: condition === "service_healthy" ? "db:healthy" : "db:running",
        },
      },
    });
    expect(error.remediation).toContain("`lando start -s db`");
    expect(error.remediation).toContain("`lando start`");
    expect(fake.execCommands).toEqual([]);
    expect(requestStarted(fake.requests, selectedWeb, fake.ids)).toBe(false);
    expect(lifecycleRequests(fake.requests, unselectedDb, dbId)).toEqual([]);
  },
);

test.each(["service_healthy", "service_started"] as const)(
  "a running but parked unselected dependency blocks a normal consumer on a required %s edge",
  async (condition) => {
    // Given: db's container is up, but it was created to hold, not to run its own process.
    const { full, selected } = unselectedDependencyCase(condition, true);
    const fake = makePodmanApi(0, [unselectedDb], [], [unselectedDb]);
    fake.inspectLabels.set(unselectedDb, { ...fake.inspectLabels.get(unselectedDb), [PARKED_LABEL]: "true" });
    const dbId = fake.ids.get(unselectedDb);

    // When
    const error = await Effect.runPromise(
      Effect.flip(
        bringUp(selected, {
          api: fake.api,
          ctx,
          ...supervisedExecFixtureOptions(fake.api),
          completionPlan: full,
        }),
      ),
    );

    // Then: the stopped-dependency refusal, worded for a parked dependency, and db stays as it was.
    expect(error).toMatchObject({
      _tag: "ServiceStartError",
      service: "web",
      details: { dependencyStopped: { service: "db", parked: true } },
    });
    expect(error.message).toContain("Dependency db is parked");
    expect(error.remediation).toContain("`lando start -s db`");
    expect(fake.execCommands).toEqual([]);
    expect(requestStarted(fake.requests, selectedWeb, fake.ids)).toBe(false);
    expect(lifecycleRequests(fake.requests, unselectedDb, dbId)).toEqual([]);
  },
);

test("a parked consumer may wait on a parked unselected dependency", async () => {
  // Given
  const { full, selected } = unselectedDependencyCase("service_started", true);
  const parkedSelected: AppPlan = makeAppPlanFixture({
    ...selected,
    services: Object.fromEntries(
      Object.entries(selected.services).map(([name, service]) => [
        name,
        { ...service, parked: true as const },
      ]),
    ),
    primaryService: selected.primaryService,
  });
  const fake = makePodmanApi(0, [unselectedDb], [], [unselectedDb]);
  fake.inspectLabels.set(unselectedDb, { ...fake.inspectLabels.get(unselectedDb), [PARKED_LABEL]: "true" });
  const dbId = fake.ids.get(unselectedDb);

  // When
  await Effect.runPromise(
    bringUp(parkedSelected, {
      api: fake.api,
      ctx,
      ...supervisedExecFixtureOptions(fake.api),
      completionPlan: full,
    }),
  );

  // Then
  expect(requestStarted(fake.requests, selectedWeb, fake.ids)).toBe(true);
  expect(lifecycleRequests(fake.requests, unselectedDb, dbId)).toEqual([]);
});

test("a stopped unselected dependency on a scratch app prescribes the scratch retry, not lando start", async () => {
  // Given
  const { full, selected } = unselectedDependencyCase("service_healthy", true);
  const scratch = { "@lando/core/scratch": { id: "bring-up-order-app" } };
  const scratchFull: AppPlan = makeAppPlanFixture({
    ...full,
    extensions: scratch,
    primaryService: full.primaryService,
  });
  const fake = makePodmanApi(0, [unselectedDb], [], [], scratchFull);

  // When
  const error = await Effect.runPromise(
    Effect.flip(
      bringUp(
        { ...selected, extensions: scratch },
        { api: fake.api, ctx, ...supervisedExecFixtureOptions(fake.api), completionPlan: scratchFull },
      ),
    ),
  );

  // Then
  expect(error).toMatchObject({
    _tag: "ServiceStartError",
    details: { dependencyStopped: { service: "db" } },
  });
  expect(error.remediation).toContain("lando scratch:logs bring-up-order-app -s db");
  expect(error.remediation).toContain("retry the scratch command");
  expect(error.remediation).not.toContain("`lando start");
});

test.each(["service_healthy", "service_started"] as const)(
  "an optional %s edge to a stopped unselected dependency lets the consumer start",
  async (condition) => {
    // Given
    const { full, selected } = unselectedDependencyCase(condition, false);
    const fake = makePodmanApi(0, [unselectedDb]);
    const dbId = fake.ids.get(unselectedDb);

    // When
    await Effect.runPromise(
      bringUp(selected, {
        api: fake.api,
        ctx,
        ...supervisedExecFixtureOptions(fake.api),
        completionPlan: full,
      }),
    );

    // Then
    expect(requestStarted(fake.requests, selectedWeb, fake.ids)).toBe(true);
    expect(lifecycleRequests(fake.requests, unselectedDb, dbId)).toEqual([]);
  },
);

test("a kept selected consumer probes no unselected dependency", async () => {
  // Given: web is already running unchanged; db is running but unhealthy.
  const { full, selected } = unselectedDependencyCase("service_healthy", true);
  const fake = makePodmanApi(1, [unselectedDb, selectedWeb], [], [unselectedDb, selectedWeb]);

  // When
  const applied = await Effect.runPromise(
    bringUp(selected, {
      api: fake.api,
      ctx,
      ...supervisedExecFixtureOptions(fake.api),
      completionPlan: full,
    }),
  );

  // Then
  expect(applied.services?.[dependentNames.web]?.action).toBe("kept");
  expect(fake.execCommands).toEqual([]);
  expect(fake.requests.some((request) => request.includes(unselectedDb))).toBe(false);
});

interface WatchDbState {
  readonly state: Readonly<Record<string, unknown>>;
  readonly restartCount?: number;
  readonly policy?: string;
}

const watchGatePlan = (
  restart: string | undefined,
  readiness: {
    readonly intervalSeconds?: number;
    readonly retries?: number;
    readonly executionTarget?: "service" | "host";
  } = {},
): AppPlan => {
  const base = planWithDependency(dependentNames.web, true);
  const db = base.services[dbName];
  if (db === undefined) throw new TypeError("Expected database service");
  const service = makeServicePlanFixture({
    ...db,
    ...(restart === undefined ? {} : { extensions: { compose: { restart } } }),
    readiness: {
      kind: "command",
      command: ["pg_isready"],
      intervalSeconds: readiness.intervalSeconds ?? 10,
      timeoutSeconds: 5,
      retries: readiness.retries ?? 2,
      ...(readiness.executionTarget === undefined ? {} : { executionTarget: readiness.executionTarget }),
    },
  });
  return makeAppPlanFixture({
    ...base,
    services: { ...base.services, [dbName]: service },
    primaryService: base.primaryService,
  });
};

const makeWatchGateApi = (
  dbStates: ReadonlyArray<WatchDbState>,
  waitExitCode: number | ReadonlyArray<number>,
  waitDelayMs = 0,
): {
  readonly api: PodmanApiClient;
  readonly counts: () => { waits: number; dbInspects: number };
  readonly fake: ReturnType<typeof makePodmanApi>;
} => {
  const fake = makePodmanApi(0);
  const request = fake.api.request;
  if (request === undefined) throw new TypeError("Expected request transport");
  const dbName = "lando-bring-up-order-app--db";
  const waitExitCodes = typeof waitExitCode === "number" ? [waitExitCode] : waitExitCode;
  let started = false;
  let dbInspects = 0;
  let waits = 0;
  const api: PodmanApiClient = {
    ...fake.api,
    request: (input) => {
      if (input.method === "POST" && input.path.endsWith("/wait")) {
        waits += 1;
        const exitCode = waitExitCodes[Math.min(waits - 1, waitExitCodes.length - 1)] ?? 0;
        const response = Effect.succeed({ status: 200, body: String(exitCode) });
        return waitDelayMs === 0
          ? response
          : Effect.sleep(Duration.millis(waitDelayMs)).pipe(Effect.andThen(response));
      }
      const dbId = fake.ids.get(dbName);
      const dbInspect =
        input.method === "GET" &&
        input.path.endsWith("/json") &&
        started &&
        (input.path === `/containers/${dbName}/json` ||
          (dbId !== undefined && input.path === `/containers/${dbId}/json`));
      return request(input).pipe(
        Effect.tap((response) =>
          Effect.sync(() => {
            if (
              input.method === "POST" &&
              input.path.endsWith("/start") &&
              (input.path.includes("--db") || (dbId !== undefined && input.path.includes(dbId)))
            )
              started = true;
            void response;
          }),
        ),
        Effect.map((response) => {
          if (!dbInspect || response.status !== 200) return response;
          const planned = dbStates[Math.min(dbInspects, dbStates.length - 1)];
          dbInspects += 1;
          if (planned === undefined) return response;
          const original = JSON.parse(response.body) as Record<string, unknown>;
          return {
            ...response,
            body: JSON.stringify({
              ...original,
              ...(planned.restartCount === undefined ? {} : { RestartCount: planned.restartCount }),
              ...(planned.policy === undefined
                ? {}
                : { HostConfig: { RestartPolicy: { Name: planned.policy } } }),
              State: planned.state,
            }),
          };
        }),
      );
    },
  };
  return { api, fake, counts: () => ({ waits, dbInspects }) };
};

test("a dependency exit watcher re-arms after an expected restart and fails promptly with the terminal exit", async () => {
  // Given a dependency that restarts once in place and then exits for good.
  const plan = watchGatePlan("on-failure");
  const startedAt = "2026-11-23T21:00:10.500000000Z";
  const restartedAt = "2026-11-23T21:00:11.000000000Z";
  const { api, counts } = makeWatchGateApi(
    [
      {
        state: { Status: "running", Running: true, StartedAt: startedAt },
        restartCount: 0,
        policy: "on-failure",
      },
      {
        state: { Status: "running", Running: true, StartedAt: restartedAt },
        restartCount: 1,
        policy: "on-failure",
      },
      {
        state: { Status: "exited", Running: false, ExitCode: 7, StartedAt: restartedAt },
        restartCount: 1,
        policy: "on-failure",
      },
    ],
    [3, 7],
  );
  // When apply probes the healthy gate while the dependency restarts and then stops.
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          bringUp(plan, {
            api,
            ctx,
            executeReadinessAttempt: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("11 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  // Then the watcher re-armed once and settled the terminal exit before the probe budget ended.
  expect(counts()).toMatchObject({ waits: 2 });
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toMatchObject({
      _tag: "ServiceStartError",
      service: "web",
      details: {
        dependencyExit: {
          service: "db",
          gate: "db:healthy",
          status: "exited",
          exitCode: 7,
          restartCount: 1,
          previousExitCode: 3,
        },
      },
    });
    expect(result.failure.message).toContain(
      "Dependency db exited with code 7 after 1 restart. Its previous exit code was 3. ",
    );
  }
});

test("a manually stopped dependency with a restart policy ends instead of re-arming", async () => {
  // Given a restart: always dependency stopped by the user; its policy is an expectation, not proof.
  const plan = watchGatePlan("always");
  const startedAt = "2026-11-23T21:00:10.500000000Z";
  const stopped = {
    state: { Status: "exited", Running: false, ExitCode: 0, StartedAt: startedAt },
    restartCount: 0,
    policy: "always",
  };
  const { api, counts } = makeWatchGateApi([stopped, stopped, stopped], 0);
  // When apply probes the healthy gate while the stopped container stays stopped.
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          bringUp(plan, {
            api,
            ctx,
            executeReadinessAttempt: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("11 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  // Then the watcher never re-arms and reports the observed terminal exit.
  expect(counts().waits).toBe(1);
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toMatchObject({
      _tag: "ServiceStartError",
      service: "web",
      details: {
        dependencyExit: { service: "db", gate: "db:healthy", status: "exited", exitCode: 0 },
      },
    });
    expect(result.failure.message).toContain(
      "Dependency db exited with code 0. Service web could not start because dependency gate db:healthy was not satisfied.",
    );
    expect(result.failure).not.toHaveProperty("details.dependencyExit.previousExitCode");
  }
});

test("a long restarting backoff keeps watching past the quiet window and re-arms when the container runs again", async () => {
  // Given a Docker-style dependency that reports restarting for longer than the 5 s quiet window,
  // then runs a new incarnation and finally exits for good.
  const plan = watchGatePlan("on-failure", { intervalSeconds: 5, retries: 40 });
  const startedAt = "2026-11-23T21:00:10.500000000Z";
  const restartedAt = "2026-11-23T21:00:11.000000000Z";
  const terminalAt = "2026-11-23T21:00:18.000000000Z";
  const restarting: WatchDbState = {
    state: { Status: "restarting", Running: true, Restarting: true, StartedAt: restartedAt },
    restartCount: 1,
    policy: "on-failure",
  };
  const { api, counts } = makeWatchGateApi(
    [
      {
        state: { Status: "running", Running: true, StartedAt: startedAt },
        restartCount: 0,
        policy: "on-failure",
      },
      ...Array.from({ length: 24 }, () => restarting),
      {
        state: { Status: "running", Running: true, StartedAt: terminalAt },
        restartCount: 2,
        policy: "on-failure",
      },
      {
        state: { Status: "exited", Running: false, ExitCode: 0, StartedAt: terminalAt },
        restartCount: 2,
        policy: "on-failure",
      },
    ],
    [3, 0],
  );
  // When apply probes the healthy gate across the long restart backoff.
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          bringUp(plan, {
            api,
            ctx,
            executeReadinessAttempt: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("15 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  // Then the restarting state never disarmed the watcher, the newer run re-armed it, and the
  // terminal exit reports the restart history.
  expect(counts().waits).toBe(2);
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toMatchObject({
      _tag: "ServiceStartError",
      service: "web",
      details: {
        dependencyExit: {
          service: "db",
          gate: "db:healthy",
          status: "exited",
          exitCode: 0,
          restartCount: 2,
          previousExitCode: 3,
        },
      },
    });
    expect(result.failure.message).toContain(
      "Dependency db exited with code 0 after 2 restarts. Its previous exit code was 3. ",
    );
  }
});

test("a crash loop that keeps advancing its restart count keeps watching until it stays quiet", async () => {
  // Given a Podman-style crash loop that is only observed exited, with its restart count and
  // start time advancing at the inspection cadence, and then stops advancing.
  const plan = watchGatePlan("always", { intervalSeconds: 5, retries: 40 });
  const base = Date.parse("2026-11-23T21:00:10.000000Z");
  const startedAt = new Date(base).toISOString();
  const states: ReadonlyArray<WatchDbState> = [
    {
      state: { Status: "running", Running: true, StartedAt: startedAt },
      restartCount: 0,
      policy: "always",
    },
    ...Array.from({ length: 20 }, (_, index) => ({
      state: {
        Status: "exited",
        Running: false,
        ExitCode: 5,
        StartedAt: new Date(base + 1_000 * (index + 1)).toISOString(),
      },
      restartCount: index + 1,
      policy: "always",
    })),
  ];
  const { api, counts } = makeWatchGateApi(states, 5);
  // When apply probes the healthy gate through the crash loop.
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          bringUp(plan, {
            api,
            ctx,
            executeReadinessAttempt: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("4 seconds");
      yield* Effect.yieldNow;
      const atFourSeconds = fiber.pollUnsafe();
      yield* TestClock.adjust("1 second");
      yield* Effect.yieldNow;
      const atFiveSeconds = fiber.pollUnsafe();
      const inspectsAtFiveSeconds = counts().dbInspects;
      yield* TestClock.adjust("5 seconds");
      return {
        atFourSeconds,
        atFiveSeconds,
        inspectsAtFiveSeconds,
        counts: counts(),
        result: yield* Fiber.join(fiber),
      };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  // Then it was still watching while the count advanced, at the 250 ms cadence, and only settled
  // after the final progress stayed unchanged for 5 seconds.
  expect(outcome.atFourSeconds).toBeUndefined();
  expect(outcome.atFiveSeconds).toBeUndefined();
  expect(outcome.inspectsAtFiveSeconds).toBeGreaterThanOrEqual(18);
  expect(outcome.inspectsAtFiveSeconds).toBeLessThanOrEqual(30);
  expect(outcome.counts.waits).toBe(1);
  expect(Result.isFailure(outcome.result)).toBe(true);
  if (Result.isFailure(outcome.result)) {
    expect(outcome.result.failure).toMatchObject({
      _tag: "ServiceStartError",
      service: "web",
      details: {
        dependencyExit: {
          service: "db",
          gate: "db:healthy",
          status: "exited",
          exitCode: 5,
          restartCount: 20,
        },
      },
    });
    expect(outcome.result.failure.message).toContain(
      "Dependency db exited with code 5 after 20 restarts. Service web",
    );
  }
});

test("a retries-exhausted dependency whose wait returns at once settles as terminal after the quiet window", async () => {
  // Given a dependency whose on-failure retries are exhausted, so wait returns immediately with
  // the exited state already in place.
  const plan = watchGatePlan("on-failure", { intervalSeconds: 5, retries: 40 });
  const startedAt = "2026-11-23T21:00:10.500000000Z";
  const exhausted: WatchDbState = {
    state: { Status: "exited", Running: false, ExitCode: 7, StartedAt: startedAt },
    restartCount: 1,
    policy: "on-failure",
  };
  const { api, counts } = makeWatchGateApi([exhausted, exhausted, exhausted], 7);
  // When apply probes the healthy gate while the stopped container stays unchanged.
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          bringUp(plan, {
            api,
            ctx,
            executeReadinessAttempt: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("4 seconds");
      yield* Effect.yieldNow;
      const beforeQuietWindow = fiber.pollUnsafe();
      yield* TestClock.adjust("2 seconds");
      return { beforeQuietWindow, counts: counts(), result: yield* Fiber.join(fiber) };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  // Then the immediate wait settled terminal only after the 5 s quiet window.
  expect(outcome.beforeQuietWindow).toBeUndefined();
  expect(outcome.counts.waits).toBe(1);
  expect(Result.isFailure(outcome.result)).toBe(true);
  if (Result.isFailure(outcome.result)) {
    expect(outcome.result.failure).toMatchObject({
      _tag: "ServiceStartError",
      service: "web",
      details: {
        dependencyExit: {
          service: "db",
          gate: "db:healthy",
          status: "exited",
          exitCode: 7,
          restartCount: 1,
        },
      },
    });
    if (outcome.result.failure._tag === "ServiceStartError") {
      expect(outcome.result.failure.details).toMatchObject({
        dependencyExit: {
          service: "db",
          gate: "db:healthy",
          status: "exited",
          exitCode: 7,
          restartCount: 1,
        },
      });
      expect(outcome.result.failure.message).toContain(
        "Dependency db exited with code 7 after 1 restart. Service web",
      );
    }
  }
});

test("an exited dependency with an absent restart policy settles after the quiet window", async () => {
  // Given a dependency with no restart policy that stops and stays exited.
  const plan = watchGatePlan(undefined);
  const startedAt = "2026-11-23T21:00:10.500000000Z";
  const running: WatchDbState = {
    state: { Status: "running", Running: true, StartedAt: startedAt },
    restartCount: 0,
  };
  const stopped: WatchDbState = {
    state: { Status: "exited", Running: false, ExitCode: 7, StartedAt: startedAt },
    restartCount: 0,
  };
  const { api } = makeWatchGateApi([running, stopped], 7);
  // When apply probes the healthy gate through the quiet window.
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          bringUp(plan, {
            api,
            ctx,
            executeReadinessAttempt: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("4 seconds");
      yield* Effect.yieldNow;
      const atFour = fiber.pollUnsafe();
      yield* TestClock.adjust("2 seconds");
      yield* Effect.yieldNow;
      const atSix = fiber.pollUnsafe();
      if (atSix === undefined) {
        yield* Fiber.interrupt(fiber);
        return { atFour, atSix };
      }
      return { atFour, atSix, result: yield* Fiber.join(fiber) };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  // Then it remained indeterminate until 5 s of continuous exited observation, then settled.
  expect(outcome.atFour).toBeUndefined();
  expect(outcome.atSix).toBeDefined();
  if (!("result" in outcome)) throw new Error("Expected the absent-policy exit to settle");
  expect(outcome.result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ServiceStartError",
      service: "web",
      details: {
        dependencyExit: {
          service: "db",
          gate: "db:healthy",
          status: "exited",
          exitCode: 7,
        },
      },
    },
  });
});

test("observations missing restart count and start time resume the quiet window without resetting it", async () => {
  // Given an exited dependency whose identity fields disappear mid-watch.
  const plan = watchGatePlan("always", { intervalSeconds: 5, retries: 40 });
  const startedAt = "2026-11-23T21:00:10.000000000Z";
  const restartedAt = "2026-11-23T21:00:11.000000000Z";
  const running: WatchDbState = {
    state: { Status: "running", Running: true, StartedAt: startedAt },
    restartCount: 0,
    policy: "always",
  };
  const withFields: WatchDbState = {
    state: { Status: "exited", Running: false, ExitCode: 7, StartedAt: restartedAt },
    restartCount: 1,
    policy: "always",
  };
  const withoutFields: WatchDbState = {
    state: { Status: "exited", Running: false, ExitCode: 7 },
    policy: "always",
  };
  const { api } = makeWatchGateApi(
    [
      running,
      ...Array.from({ length: 8 }, () => withFields),
      ...Array.from({ length: 20 }, () => withoutFields),
    ],
    7,
  );
  // When apply probes the healthy gate as the fields disappear.
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          bringUp(plan, {
            api,
            ctx,
            executeReadinessAttempt: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("4 seconds");
      yield* Effect.yieldNow;
      const atFour = fiber.pollUnsafe();
      yield* TestClock.adjust("2 seconds");
      yield* Effect.yieldNow;
      const atSix = fiber.pollUnsafe();
      if (atSix === undefined) {
        yield* Fiber.interrupt(fiber);
        return { atFour, atSix };
      }
      return { atFour, atSix, result: yield* Fiber.join(fiber) };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  // Then the quiet window continued from the first exited observation and did not restart.
  expect(outcome.atFour).toBeUndefined();
  expect(outcome.atSix).toBeDefined();
  if (!("result" in outcome)) throw new Error("Expected the fieldless exit to settle");
  expect(outcome.result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ServiceStartError",
      service: "web",
      details: {
        dependencyExit: {
          service: "db",
          gate: "db:healthy",
          status: "exited",
          exitCode: 7,
        },
      },
    },
  });
});

test("alternating running and exited observations without identity fields keep watching", async () => {
  // Given a crash loop that never reports its restart count or start time and alternates
  // between running and exited observations before finally staying exited.
  const plan = watchGatePlan("always", { intervalSeconds: 5, retries: 40 });
  const running: WatchDbState = {
    state: { Status: "running", Running: true },
    policy: "always",
  };
  const exited: WatchDbState = {
    state: { Status: "exited", Running: false, ExitCode: 5 },
    policy: "always",
  };
  const { api } = makeWatchGateApi(
    [running, ...Array.from({ length: 40 }, (_, index) => (index % 2 === 0 ? exited : running)), exited],
    5,
  );
  // When apply probes the healthy gate across the alternating observations.
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          bringUp(plan, {
            api,
            ctx,
            executeReadinessAttempt: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("10 seconds");
      yield* Effect.yieldNow;
      const atTen = fiber.pollUnsafe();
      yield* TestClock.adjust("6 seconds");
      yield* Effect.yieldNow;
      const atSixteen = fiber.pollUnsafe();
      if (atSixteen === undefined) {
        yield* Fiber.interrupt(fiber);
        return { atTen, atSixteen };
      }
      return { atTen, atSixteen, result: yield* Fiber.join(fiber) };
    }).pipe(Effect.provide(TestClock.layer())),
  );
  // Then each running observation broke the quiet window until the final exited run held.
  expect(outcome.atTen).toBeUndefined();
  expect(outcome.atSixteen).toBeDefined();
  if (!("result" in outcome)) throw new Error("Expected the alternating crash loop to settle");
  expect(outcome.result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ServiceStartError",
      service: "web",
      details: {
        dependencyExit: {
          service: "db",
          gate: "db:healthy",
          status: "exited",
          exitCode: 5,
        },
      },
    },
  });
});

test("an unverifiable running incarnation disarms with the unverified unavailable reason", async () => {
  // Given a dependency whose running observation cannot prove the same incarnation.
  const plan = watchGatePlan("always");
  const startedAt = "2026-11-23T21:00:10.500000000Z";
  const running: WatchDbState = {
    state: { Status: "running", Running: true, StartedAt: startedAt },
    restartCount: 0,
    policy: "always",
  };
  const unverifiable: WatchDbState = {
    state: { Status: "running", Running: true },
    policy: "always",
  };
  const { api } = makeWatchGateApi([running, unverifiable], 0);
  // When apply probes the healthy gate while the fresh identity is unverifiable.
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          bringUp(plan, {
            api,
            ctx,
            executeReadinessAttempt: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "" }),
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("11 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  // Then the disarmed watcher leaves the unverified reason for probe exhaustion.
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toMatchObject({
      _tag: "ServiceStartError",
      service: "web",
      details: {
        dependencyUnavailable: { service: "db", gate: "db:healthy", reason: "unverified" },
      },
    });
  }
});

test("host-green verification attaches the previous exit code observed by the watcher", async () => {
  // Given a host-probed dependency that exits 3, restarts, and is observed exited 0.
  const plan = watchGatePlan("on-failure", { executionTarget: "host" });
  const startedAt = "2026-11-23T21:00:10.500000000Z";
  const restartedAt = "2026-11-23T21:00:11.000000000Z";
  const { api: baseApi } = makeWatchGateApi(
    [
      {
        state: { Status: "running", Running: true, StartedAt: startedAt },
        restartCount: 0,
        policy: "on-failure",
      },
      {
        state: { Status: "running", Running: true, StartedAt: restartedAt },
        restartCount: 1,
        policy: "on-failure",
      },
      {
        state: { Status: "exited", Running: false, ExitCode: 0, StartedAt: restartedAt },
        restartCount: 1,
        policy: "on-failure",
      },
    ],
    [3, 0],
  );
  const request = baseApi.request;
  if (request === undefined) throw new TypeError("Expected request transport");
  const rearmed = Deferred.makeUnsafe<void>();
  let waits = 0;
  const api: PodmanApiClient = {
    ...baseApi,
    request: (input) => {
      if (input.method === "POST" && input.path.endsWith("/wait")) {
        waits += 1;
        if (waits === 2) return Deferred.succeed(rearmed, undefined).pipe(Effect.andThen(Effect.never));
      }
      return request(input);
    },
  };
  // When the host probe succeeds only after the watcher has re-armed on the newer run.
  const result = await Effect.runPromise(
    bringUp(plan, {
      api,
      ctx,
      executeReadinessAttempt: () =>
        Deferred.await(rearmed).pipe(Effect.as({ exitCode: 0, stdout: "", stderr: "" })),
    }).pipe(Effect.timeout("5 seconds")),
  ).catch((error: unknown) => error);
  // Then the host-green terminal exit carries the watcher's previous exit code.
  expect(result).toMatchObject({
    _tag: "ServiceStartError",
    service: "web",
    details: {
      dependencyExit: {
        service: "db",
        gate: "db:healthy",
        status: "exited",
        exitCode: 0,
        restartCount: 1,
        previousExitCode: 3,
      },
    },
  });
});

test("a green healthy gate cancels the dependency watcher's in-flight native wait", async () => {
  // Given a native wait that stays held until the gate's probe turns green.
  const plan = planWithDependency(dependentNames.web, true);
  const fake = makePodmanApi(0);
  const request = fake.api.request;
  if (request === undefined) throw new TypeError("Expected request transport");
  const waitStarted = Deferred.makeUnsafe<void>();
  let waitInterrupted = false;
  const api: PodmanApiClient = {
    ...fake.api,
    request: (input) => {
      if (input.method === "POST" && input.path.endsWith("/wait")) {
        return Deferred.succeed(waitStarted, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              waitInterrupted = true;
            }),
          ),
        );
      }
      return request(input);
    },
  };
  // When the probe becomes green while the wait is in flight.
  const result = await Effect.runPromise(
    bringUp(plan, {
      api,
      ctx,
      executeReadinessAttempt: () =>
        Deferred.await(waitStarted).pipe(Effect.as({ exitCode: 0, stdout: "", stderr: "" })),
    }),
  );
  // Then the watcher was cancelled and the dependent started.
  expect(result.changed).toBe(true);
  expect(waitInterrupted).toBe(true);
  expect(requestStarted(fake.requests, "lando-bring-up-order-app--web", fake.ids)).toBe(true);
});

test("re-arming the dependency exit watcher never resets the probe retry budget", async () => {
  // Given a dependency that restarts in place every second while its probe keeps failing.
  const plan = watchGatePlan("always");
  const states: ReadonlyArray<WatchDbState> = Array.from({ length: 20 }, (_, index) => ({
    state: {
      Status: "running",
      Running: true,
      StartedAt: `2026-11-23T21:00:${String(10 + index).padStart(2, "0")}.000000000Z`,
    },
    restartCount: index,
    policy: "always",
  }));
  const { api, counts } = makeWatchGateApi(states, 7, 1_000);
  let attempts = 0;
  // When apply probes the healthy gate across those restarts.
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        Effect.result(
          bringUp(plan, {
            api,
            ctx,
            executeReadinessAttempt: () =>
              Effect.sync(() => {
                attempts += 1;
                return { exitCode: 1, stdout: "", stderr: "" };
              }),
          }),
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("11 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  // Then the original two probe attempts exhaust at their original cadence.
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toMatchObject({ _tag: "ServiceStartError", service: "web" });
  }
  expect(attempts).toBe(2);
  expect(counts().waits).toBeGreaterThanOrEqual(2);
});
