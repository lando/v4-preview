import { expect, test } from "bun:test";
import { AbsolutePath, AppId, type AppPlan, ProviderId, type ServicePlan } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { APP_LABEL, APP_ROOT_LABEL, PARKED_LABEL } from "../src/labels.ts";
import { containerOwnershipLabels } from "../src/native-ownership.ts";
import { inspect } from "../src/podman/inspect.ts";

const service: ServicePlan = makeServicePlanFixture({ type: "node", provider: ProviderId.make("podman") });
const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("inspect-state"),
  name: "inspect-state",
  slug: "inspect-state",
  root: AbsolutePath.make("/tmp/inspect-state"),
  provider: service.provider,
  services: { [service.name]: service },
  primaryService: undefined,
});

test("projects mounts, connections, and stop settings from one container inspect request", async () => {
  const requests: string[] = [];
  const result = await Effect.runPromise(
    inspect(
      plan,
      { app: plan.id, service: service.name },
      {
        api: {
          request: (request) =>
            Effect.sync(() => {
              requests.push(request.path);
              return {
                status: 200,
                body: JSON.stringify({
                  State: { Running: true, StartedAt: "2026-11-23T21:00:10.5Z" },
                  RestartCount: 2,
                  Config: { StopSignal: "2", StopTimeout: 7 },
                  Mounts: [{ Type: "volume", Name: "db", Destination: "/data", RW: true }],
                  NetworkSettings: { Ports: { "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "8080" }] } },
                }),
              };
            }),
        },
        ctx: { providerId: "podman", remediation: "Retry inspect.", env: {} },
      },
    ),
  );
  expect(requests).toEqual(["/containers/lando-inspect-state--web/json"]);
  expect(result.mounts).toEqual({
    status: "present",
    mounts: [{ type: "volume", source: "db", target: "/data", readOnly: false }],
  });
  expect(result.publications).toEqual({
    status: "present",
    bindings: [{ port: 80, transport: "tcp", bindAddress: "127.0.0.1", hostPort: 8080 }],
  });
  expect(result.stop).toEqual({ signal: "SIGINT", gracePeriodSeconds: 7 });
  expect(result.restartCount).toBe(2);
  expect(result.lastStartedAt?.toISOString()).toBe("2026-11-23T21:00:10.500Z");
});

test("marks mounts missing only when the container is absent", async () => {
  const result = await Effect.runPromise(
    inspect(
      plan,
      { app: plan.id, service: service.name },
      {
        api: { request: () => Effect.succeed({ status: 404, body: "" }) },
        ctx: { providerId: "podman", remediation: "Retry inspect.", env: {} },
      },
    ),
  );
  expect(result.status).toBe("absent");
  expect(result.mounts).toEqual({ status: "missing" });
  expect(result).not.toHaveProperty("stop");
  expect(result).not.toHaveProperty("restartCount");
  expect(result).not.toHaveProperty("lastStartedAt");
});

test("omits a malformed restart count while keeping the rest of the observation", async () => {
  const result = await Effect.runPromise(
    inspect(
      plan,
      { app: plan.id, service: service.name },
      {
        api: {
          request: () =>
            Effect.succeed({
              status: 200,
              body: JSON.stringify({
                State: { Running: true, Status: "running" },
                RestartCount: "2",
              }),
            }),
        },
        ctx: { providerId: "podman", remediation: "Retry inspect.", env: {} },
      },
    ),
  );
  expect(result.status).toBe("running");
  expect(result).not.toHaveProperty("restartCount");
});

test.each([123, true, { at: "2026-11-23T21:00:10.5Z" }])(
  "omits a malformed start time %j while keeping the restart count",
  async (StartedAt) => {
    const result = await Effect.runPromise(
      inspect(
        plan,
        { app: plan.id, service: service.name },
        {
          api: {
            request: () =>
              Effect.succeed({
                status: 200,
                body: JSON.stringify({
                  State: { Running: true, Status: "running", StartedAt },
                  RestartCount: 2,
                }),
              }),
          },
          ctx: { providerId: "podman", remediation: "Retry inspect.", env: {} },
        },
      ),
    );
    expect(result.status).toBe("running");
    expect(result.restartCount).toBe(2);
    expect(result).not.toHaveProperty("lastStartedAt");
  },
);

test.each([{}, { State: {} }, { State: { Status: "unrecognized" } }])(
  "preserves unknown state when successful inspect lacks state evidence: %j",
  async (body) => {
    // Given a successful but inconclusive engine response.
    const api = { request: () => Effect.succeed({ status: 200, body: JSON.stringify(body) }) };
    // When
    const result = await Effect.runPromise(
      inspect(
        plan,
        { app: plan.id, service: service.name },
        {
          api,
          ctx: { providerId: "podman", remediation: "Retry inspect.", env: {} },
        },
      ),
    );
    // Then
    expect(result).toMatchObject({
      status: "unknown",
      publications: { status: "unknown" },
    });
  },
);

test.each([
  ["created", "created"],
  ["exited", "exited"],
  ["dead", "dead"],
  ["stopped", "exited"],
] as const)("retains known stopped evidence for %s", async (Status, expected) => {
  // Given
  const api = {
    request: () => Effect.succeed({ status: 200, body: JSON.stringify({ State: { Status } }) }),
  };
  // When
  const result = await Effect.runPromise(
    inspect(
      plan,
      { app: plan.id, service: service.name },
      {
        api,
        ctx: { providerId: "podman", remediation: "Retry inspect.", env: {} },
      },
    ),
  );
  // Then
  expect(result).toMatchObject({ status: expected });
});

test.each([true, false])(
  "does not claim a foreign-root container as owned (coherent=%s)",
  async (coherent) => {
    // Given: the planned service name is held by another Lando app's container.
    const foreignRoot = "/home/me/other";
    const labels = {
      ...containerOwnershipLabels(plan, service.name),
      [APP_ROOT_LABEL]: foreignRoot,
      [APP_LABEL]: coherent ? "other-app" : "",
    };
    // When
    const result = await Effect.runPromise(
      inspect(
        plan,
        { app: plan.id, service: service.name },
        {
          api: {
            request: () =>
              Effect.succeed({
                status: 200,
                body: JSON.stringify({
                  Id: "foreign-container",
                  State: { Running: true, Status: "running" },
                  Config: { Labels: labels },
                  NetworkSettings: { Ports: {} },
                }),
              }),
          },
          ctx: { providerId: "podman", remediation: "Retry inspect.", env: {} },
        },
      ),
    );
    // Then: no container identity or running claim for this plan.
    expect(result).toMatchObject({
      status: "unknown",
      publications: { status: "unknown" },
      mounts: { status: "unknown" },
    });
    expect(result.containerId).toBeUndefined();
    expect(result.labels?.[APP_ROOT_LABEL]).toBe(foreignRoot);
  },
);

test.each([
  ["running", { Running: true, Status: "running" }, true],
  ["exited", { Running: false, Status: "exited", ExitCode: 0 }, false],
] as const)("reports parked from the creation label only while %s", async (_label, state, parked) => {
  const result = await Effect.runPromise(
    inspect(
      plan,
      { app: plan.id, service: service.name },
      {
        api: {
          request: () =>
            Effect.succeed({
              status: 200,
              body: JSON.stringify({
                State: state,
                Config: {
                  Labels: { ...containerOwnershipLabels(plan, service.name), [PARKED_LABEL]: "true" },
                },
              }),
            }),
        },
        ctx: { providerId: "podman", remediation: "Retry inspect.", env: {} },
      },
    ),
  );
  expect(result.status).toBe(parked ? "running" : "exited");
  expect("parked" in result && result.parked === true).toBe(parked);
});
