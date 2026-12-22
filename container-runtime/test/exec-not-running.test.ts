import { describe, expect, test } from "bun:test";
import { AbsolutePath, AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { CommandSpec } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Stream } from "effect";
import type { EngineHttpApi, EngineHttpRequest, EngineHttpResponse } from "../src/engine-api.ts";
import { serviceContainerName } from "../src/plan.ts";
import { exec } from "../src/podman/exec.ts";
import { exec as transportExec } from "../src/podman/exec-transport.ts";
import { fixtureHelperMount, fixtureHelperOptions } from "./support/exec-supervision.ts";

const providerId = ProviderId.make("lando");
const service = ServiceName.make("web");

const plan = makeAppPlanFixture({
  id: AppId.make("exec-stopped-app"),
  name: "exec-stopped-app",
  slug: "exec-stopped-app",
  root: AbsolutePath.make("/tmp/exec-stopped-app"),
  provider: providerId,
  services: {
    [service]: makeServicePlanFixture({
      name: service,
      type: "node",
      provider: providerId,
      artifact: { kind: "ref", ref: "node:22-alpine" },
    }),
  },
});

const containerName = serviceContainerName(plan, service);
const containerId = "cid-web";
const containerPath = `/containers/${encodeURIComponent(containerName)}`;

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

// The pinned helper mount a supervised exec must prove before it creates anything.
const helperMount = {
  Source: fixtureHelperMount.source,
  Destination: fixtureHelperMount.target,
  RW: false,
};

const inspected = (
  status: string,
  exitCode?: number,
  { oomKilled, stopSignal }: { readonly oomKilled?: boolean; readonly stopSignal?: string } = {},
): EngineHttpResponse => ({
  status: 200,
  body: JSON.stringify({
    Id: containerId,
    State: { Status: status, Running: status === "running", ExitCode: exitCode, OOMKilled: oomKilled },
    Config: { StopSignal: stopSignal },
    Mounts: [helperMount],
  }),
});

const fakeEngine = (create: EngineHttpResponse, inspect: EngineHttpResponse) => {
  const requests: EngineHttpRequest[] = [];
  const api: EngineHttpApi = {
    request: (input) => {
      requests.push(input);
      // A raw exec names the container; a supervised one names the container id its inspection saw.
      if (
        input.method === "POST" &&
        (input.path === `${containerPath}/exec` || input.path === `/containers/${containerId}/exec`)
      )
        return Effect.succeed(create);
      if (
        input.method === "GET" &&
        (input.path === `${containerPath}/json` || input.path === `/containers/${containerId}/json`)
      )
        return Effect.succeed(inspect);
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
  Effect.runPromise(Effect.flip(transportExec(plan, target, payload, { api, ctx: ctxFor(id) })));
const supervisorOptions = (api: EngineHttpApi, id: string) => ({
  api,
  ctx: ctxFor(id),
  resolveContainerHelper: fixtureHelperOptions.resolveContainerHelper,
  helperTarget: fixtureHelperOptions.helperTarget,
});
const ttyExec: ExecPath = (api, id) =>
  Effect.runPromise(Effect.flip(exec(plan, target, { ...payload, tty: true }, supervisorOptions(api, id))));

const paths = [
  { path: "raw exec", run: rawExec, supervises: false },
  // `exec` collects the supervised stream, so one row covers both provider entry points.
  { path: "supervised exec", run: ttyExec, supervises: true },
] as const;

const matrix = engines.flatMap((engine) => paths.map((path) => ({ ...engine, ...path })));

const startRemediation = "Run `lando start`, then retry.";

describe.each(matrix)("$engine $path", ({ engine, refusal, run, supervises }) => {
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
    // A supervised exec reads the state from the inspection it makes before creating anything;
    // a raw exec inspects once, after the refused create.
    expect({ creates: fake.creates(), inspections: fake.inspections() }).toEqual(
      supervises ? { creates: 0, inspections: 1 } : { creates: 1, inspections: 1 },
    );
  });

  test.each([
    { failure: "an error", exitCode: 4, state: {} },
    { failure: "an abort", exitCode: 134, state: {} },
    { failure: "a segmentation fault", exitCode: 139, state: {} },
    { failure: "running out of memory", exitCode: 137, state: { oomKilled: true } },
  ])(
    "a command that ended with $failure names its code and logs before the retry",
    async ({ exitCode, state }) => {
      const fake = fakeEngine(refusal, inspected("exited", exitCode, state));

      const error = await run(fake.api, engine);

      expect(error).toMatchObject({
        _tag: "ServiceExecError",
        message: `Service web is not running: its command exited with code ${exitCode}.`,
        details: { containerState: "exited", exitCode },
        remediation:
          "Run `lando logs -s web` to see why its command exited, then run `lando start` and retry.",
      });
      expect(fake.inspections()).toBe(1);
    },
  );

  test.each([
    { end: "finished successfully", exitCode: 0, stopSignal: undefined },
    { end: "was stopped with SIGTERM", exitCode: 143, stopSignal: "15" },
    { end: "was killed after its grace period", exitCode: 137, stopSignal: "15" },
    { end: "was stopped with its own stop signal", exitCode: 131, stopSignal: "SIGQUIT" },
  ])("a container whose command $end only needs a start", async ({ exitCode, stopSignal }) => {
    const fake = fakeEngine(
      refusal,
      inspected("exited", exitCode, stopSignal === undefined ? {} : { stopSignal }),
    );

    const error = await run(fake.api, engine);

    expect(error).toMatchObject({
      message: "Service web is not running.",
      remediation: startRemediation,
    });
    // The observed code stays readable whatever ended the command.
    expect(error).toHaveProperty("details", { containerState: "exited", exitCode });
    expect(fake.inspections()).toBe(1);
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

  test("an inspection that shows a running container keeps the create refusal", async () => {
    // Given an engine that refuses exec create while inspect shows a running container
    const fake = fakeEngine(refusal, inspected("running"));

    // When a command is run in the service
    const error = await run(fake.api, engine);

    // Then the engine's refusal is reported, not a stopped service
    expect(error).toMatchObject({
      _tag: "ServiceExecError",
      message: `provider-${engine} failed to create an exec session.`,
      details: { status: refusal.status },
    });
    // A supervised exec inspects before its create and again after the refusal; a raw exec only after.
    expect({ creates: fake.creates(), inspections: fake.inspections() }).toEqual(
      supervises ? { creates: 1, inspections: 2 } : { creates: 1, inspections: 1 },
    );
  });

  test.each([
    { observed: "unavailable", inspect: { status: 503, body: "" } },
    { observed: "malformed", inspect: { status: 200, body: '{"State":{"Status":42}}' } },
  ])("an inspection that shows $observed keeps the create refusal", async ({ inspect }) => {
    // Given an engine that refuses exec create while its inspect cannot prove the container stopped
    const fake = fakeEngine(refusal, inspect);

    // When a command is run in the service
    const error = await run(fake.api, engine);

    // Then the engine's refusal is reported, not a stopped service
    if (!supervises) {
      expect(error).toMatchObject({
        _tag: "ServiceExecError",
        message: `provider-${engine} failed to create an exec session.`,
        details: { status: refusal.status },
      });
      expect(fake.inspections()).toBe(1);
      return;
    }
    // A supervised exec fails closed when its own inspection cannot prove the container's state.
    expect(error).toMatchObject({
      _tag: "ServiceExecError",
      message: "Container command supervision failed (container-inspect).",
    });
    expect({ creates: fake.creates(), inspections: fake.inspections() }).toEqual({
      creates: 0,
      inspections: 1,
    });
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

const scratchRemediation =
  "A stopped scratch app can't be started again. Create a new one with `lando scratch:start --fork` or `lando scratch:start --from <recipe>`, and remove this one with `lando scratch:destroy scratch-demo`.";
const appKinds = [
  {
    kind: "global",
    app: { id: AppId.make("global") },
    start: "Run `lando global:start`, then retry.",
    failed:
      "Run `lando global:logs -s web` to see why its command exited, then run `lando global:start` and retry.",
  },
  {
    kind: "scratch",
    app: { id: AppId.make("scratch-demo"), extensions: { "@lando/core/scratch": {} } },
    start: scratchRemediation,
    failed: `Run \`lando scratch:logs scratch-demo -s web\` to see why its command exited. ${scratchRemediation}`,
  },
];

test.each(
  appKinds.flatMap(({ kind, app, start, failed }) => [
    { kind, app, state: "failed", inspect: inspected("exited", 4), remediation: failed },
    { kind, app, state: "stopped", inspect: inspected("exited", 143), remediation: start },
    { kind, app, state: "created", inspect: inspected("created"), remediation: start },
    { kind, app, state: "dead", inspect: inspected("dead", 1), remediation: start },
    { kind, app, state: "absent", inspect: { status: 404, body: "{}" }, remediation: start },
  ]),
)("a $state service in a $kind app gets that app's own commands", async ({ app, inspect, remediation }) => {
  const kindPlan = { ...plan, ...app };
  const api: EngineHttpApi = {
    request: (input) => Effect.succeed(input.method === "POST" ? engines[0].refusal : inspect),
    stream: () => Stream.die("exec start must not run"),
  };

  const error = await Effect.runPromise(
    Effect.flip(
      transportExec(kindPlan, { app: kindPlan.id, service }, payload, { api, ctx: ctxFor("podman") }),
    ),
  );

  expect(error.remediation).toBe(remediation);
});

describe("a pinned target binds dispatch to that native container", () => {
  const attachFrame = (stream: 1 | 2, text: string): Uint8Array => {
    const payload = new TextEncoder().encode(text);
    const frame = new Uint8Array(8 + payload.length);
    frame[0] = stream;
    new DataView(frame.buffer).setUint32(4, payload.length);
    frame.set(payload, 8);
    return frame;
  };
  const pinned = { ...target, expectedContainerId: "pinned-id" } as const;

  test.each(engines)(
    "$engine: a raw exec creates its exec session on the pinned id, not the name",
    async ({ engine }) => {
      // Given an engine that only answers for the pinned container id
      const creates: string[] = [];
      const api: EngineHttpApi = {
        request: (input) => {
          if (
            input.method === "POST" &&
            input.path.startsWith("/containers/") &&
            input.path.endsWith("/exec")
          ) {
            creates.push(input.path);
            return Effect.succeed({ status: 201, body: JSON.stringify({ Id: "pinned-exec" }) });
          }
          if (input.method === "GET" && input.path === "/exec/pinned-exec/json")
            return Effect.succeed({ status: 200, body: JSON.stringify({ Running: false, ExitCode: 0 }) });
          return Effect.die(`unexpected ${input.method} ${input.path}`);
        },
        stream: (input) =>
          Stream.suspend(() => {
            input.onResponseHead?.();
            return Stream.fromIterable([attachFrame(1, "ok\n")]);
          }),
      };

      // When a raw command is run with the observed container pinned
      const result = await Effect.runPromise(
        exec(plan, pinned, payload, { api, ctx: ctxFor(engine), raw: true }),
      );

      // Then the exec session belongs to the pinned container and never the service name
      expect(result).toEqual({ exitCode: 0, stdout: "ok\n", stderr: "" });
      expect(creates).toEqual([`/containers/${encodeURIComponent("pinned-id")}/exec`]);
    },
  );

  test.each(engines)(
    "$engine: a raw exec refuses a replaced container instead of using the name",
    async ({ engine }) => {
      // Given an engine whose pinned container no longer exists while the service name resolves
      const paths: string[] = [];
      const api: EngineHttpApi = {
        request: (input) => {
          paths.push(`${input.method} ${input.path}`);
          if (input.method === "POST" && input.path === `/containers/${encodeURIComponent("pinned-id")}/exec`)
            return Effect.succeed({ status: 404, body: '{"message":"no such container"}' });
          return Effect.die(`unexpected ${input.method} ${input.path}`);
        },
        stream: () => Stream.die("the exec must not start"),
      };

      // When a raw command is run with the replaced container pinned
      const error = await Effect.runPromise(
        Effect.flip(exec(plan, pinned, payload, { api, ctx: ctxFor(engine), raw: true })),
      );

      // Then the absence fails the command and the service name is never addressed
      expect(error).toMatchObject({
        _tag: "ServiceExecError",
        message: "Service web is not running.",
        details: { containerState: "absent" },
        remediation: startRemediation,
      });
      expect(paths).toEqual([`POST /containers/${encodeURIComponent("pinned-id")}/exec`]);
    },
  );
});
