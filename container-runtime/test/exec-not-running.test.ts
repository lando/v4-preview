import { describe, expect, test } from "bun:test";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { CommandSpec } from "@lando/sdk/services";
import { DateTime, Effect, Stream } from "effect";

import type { EngineHttpApi, EngineHttpRequest, EngineHttpResponse } from "../src/engine-api.ts";
import { serviceContainerName } from "../src/plan.ts";
import { execStream } from "../src/podman/exec.ts";
import { exec } from "../src/podman/exec-transport.ts";

const providerId = ProviderId.make("lando");
const service = ServiceName.make("web");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-11-24T00:00:00Z"),
  source: "container-runtime/exec-not-running.test.ts",
  runtime: 4 as const,
};

const plan = {
  id: AppId.make("exec-stopped-app"),
  name: "exec-stopped-app",
  slug: "exec-stopped-app",
  root: AbsolutePath.make("/tmp/exec-stopped-app"),
  provider: providerId,
  services: {
    [service]: {
      name: service,
      type: "node",
      provider: providerId,
      artifact: { kind: "ref", ref: "node:22-alpine" },
      environment: {},
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata,
      extensions: {},
    },
  },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
} as const satisfies AppPlan;

const containerPath = `/containers/${encodeURIComponent(serviceContainerName(plan, service))}`;

// What each engine answers when asked to create an exec session in a container that is not running.
const engines = [
  {
    engine: "podman",
    refusal: {
      status: 500,
      body: JSON.stringify({
        cause: "container state improper",
        message: "can only create exec sessions on running containers: container state improper",
        response: 500,
      }),
    },
  },
  {
    engine: "docker",
    refusal: { status: 409, body: JSON.stringify({ message: "Container is not running" }) },
  },
] as const;

const inspected = (status: string): EngineHttpResponse => ({
  status: 200,
  body: JSON.stringify({ Id: "cid-web", State: { Status: status, Running: status === "running" } }),
});

const fakeEngine = (create: EngineHttpResponse, inspect: EngineHttpResponse) => {
  const requests: EngineHttpRequest[] = [];
  const api: EngineHttpApi = {
    request: (input) => {
      requests.push(input);
      if (input.method === "POST" && input.path === `${containerPath}/exec`) return Effect.succeed(create);
      if (input.method === "GET" && input.path === `${containerPath}/json`) return Effect.succeed(inspect);
      throw new Error(`Unexpected engine request: ${input.method} ${input.path}`);
    },
    stream: () => Stream.die("exec start must not run"),
  };
  return {
    api,
    creates: () => requests.filter((input) => input.method === "POST").length,
    inspections: () => requests.filter((input) => input.method === "GET").length,
  };
};

type ExecPath = (api: EngineHttpApi, providerId: string) => Promise<unknown>;

const ctxFor = (id: string) => ({ providerId: id, remediation: "Run `lando setup` and retry.", env: {} });
const target = { app: plan.id, service };
const payload = { command: ["php", "-v"] } satisfies CommandSpec;

const rawExec: ExecPath = (api, id) =>
  Effect.runPromise(Effect.flip(exec(plan, target, payload, { api, ctx: ctxFor(id), raw: true })));
const ttyExec: ExecPath = (api, id) =>
  Effect.runPromise(Effect.flip(exec(plan, target, { ...payload, tty: true }, { api, ctx: ctxFor(id) })));
const ttyExecStream: ExecPath = (api, id) =>
  Effect.runPromise(
    Effect.flip(
      Effect.scoped(
        Stream.runCollect(execStream(plan, target, { ...payload, tty: true }, { api, ctx: ctxFor(id) })),
      ),
    ),
  );

const paths = [
  { path: "raw exec", run: rawExec, preInspects: false },
  { path: "tty exec", run: ttyExec, preInspects: true },
  { path: "tty execStream", run: ttyExecStream, preInspects: true },
] as const;

const matrix = engines.flatMap((engine) => paths.map((path) => ({ ...engine, ...path })));

const startRemediation = "Run `lando start`, then retry.";

describe.each(matrix)("$engine $path", ({ engine, refusal, run, preInspects }) => {
  test.each(["exited", "created", "dead"])("a %s container fails as not running", async (state) => {
    // Given an engine that refuses exec create and inspects the container in that state
    const fake = fakeEngine(refusal, inspected(state));

    // When a command is run in the service
    const error = await run(fake.api, engine);

    // Then the caller is told the service is not running and to start the app
    expect(error).toMatchObject({
      _tag: "ServiceExecError",
      service: "web",
      message: "Service web is not running.",
      details: { containerState: state },
      remediation: startRemediation,
    });
    // A wrapped exec reads the state from the inspection it already makes, so it creates nothing,
    // not even the umask probe; a raw exec inspects once, after the refused create.
    expect({ creates: fake.creates(), inspections: fake.inspections() }).toEqual(
      preInspects ? { creates: 0, inspections: 1 } : { creates: 1, inspections: 1 },
    );
  });

  test("a container that no longer exists fails as not running with state absent", async () => {
    // Given an engine whose inspect answers 404 for the container
    const fake = fakeEngine(refusal, { status: 404, body: '{"message":"no such container"}' });

    // When a command is run in the service
    const error = await run(fake.api, engine);

    // Then the caller is told to start the app
    expect(error).toMatchObject({
      _tag: "ServiceExecError",
      message: "Service web is not running.",
      details: { containerState: "absent" },
      remediation: startRemediation,
    });
  });

  test.each([
    { observed: "running", inspect: inspected("running") },
    { observed: "unavailable", inspect: { status: 503, body: "" } },
    { observed: "malformed", inspect: { status: 200, body: '{"State":{"Status":42}}' } },
  ])("an inspection that shows $observed keeps the create refusal", async ({ inspect }) => {
    // Given an engine that refuses exec create while inspect does not show a stopped container
    const fake = fakeEngine(refusal, inspect);

    // When a command is run in the service
    const error = await run(fake.api, engine);

    // Then the engine's refusal is reported, not a stopped service
    expect(error).toMatchObject({
      _tag: "ServiceExecError",
      message: `provider-${engine} failed to create an exec session.`,
      details: { status: refusal.status },
    });
    if (!preInspects) expect(fake.inspections()).toBe(1);
  });
});

test.each(engines)(
  "$engine: exec create answering 404 is an absent container without inspection",
  async ({ engine }) => {
    // Given an engine that has no such container
    const fake = fakeEngine({ status: 404, body: '{"message":"no such container"}' }, inspected("running"));

    // When a raw command is run in the service
    const error = await rawExec(fake.api, engine);

    // Then the absence is reported from the create response alone
    expect(error).toMatchObject({
      _tag: "ServiceExecError",
      message: "Service web is not running.",
      details: { containerState: "absent" },
      remediation: startRemediation,
    });
    expect(fake.inspections()).toBe(0);
  },
);
