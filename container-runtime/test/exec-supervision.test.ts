import { describe, expect, test } from "bun:test";
import { ProviderUnavailableError, ServiceExecError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Deferred, Effect, Exit, Fiber, Schema, Stream } from "effect";
import type { EngineHttpApi, EngineHttpRequest } from "../src/engine-api.ts";
import {
  execDataFrames,
  execEofFrame,
  execResizeFrame,
  execSignalFrame,
  terminalSizeArgument,
} from "../src/exec-control.ts";
import { supervisedExecStream } from "../src/exec-supervision.ts";
import { execStream as dispatchExecStream } from "../src/podman/exec.ts";

const ctx = { providerId: "docker", remediation: "Reconnect the provider.", env: {} };
const service = ServiceName.make("web");
const provider = ProviderId.make("docker");
const plan = makeAppPlanFixture({
  id: AppId.make("exec-supervision"),
  name: "Exec",
  slug: "exec-supervision",
  root: AbsolutePath.make("/tmp/exec-supervision"),
  provider,
  services: {
    [service]: makeServicePlanFixture({
      type: "node",
      provider,
      artifact: { kind: "ref" as const, ref: "node:22" },
    }),
  },
});
const target = { app: plan.id, service };
const helperTarget = { os: "linux", arch: "x64" } as const;
const helper = {
  path: AbsolutePath.make("/fixture/linux-x64/lando-container-helper"),
  digest: "a".repeat(64),
  target: helperTarget,
};
const frame = (text: string, stream = 1) => {
  const bytes = new TextEncoder().encode(text);
  const result = new Uint8Array(8 + bytes.length);
  result[0] = stream;
  new DataView(result.buffer).setUint32(4, bytes.length);
  result.set(bytes, 8);
  return result;
};
const fixture = (mounted = true) => {
  const requests: EngineHttpRequest[] = [];
  const input: Uint8Array[] = [];
  const api: EngineHttpApi = {
    request: (request) =>
      Effect.sync(() => {
        requests.push(request);
        const control =
          Schema.is(Schema.Struct({ Cmd: Schema.Array(Schema.String) }))(request.body) &&
          request.body.Cmd[1] === "exec-signal";
        return {
          status: 200,
          body: JSON.stringify(
            request.path.startsWith("/containers/") && request.method === "GET"
              ? {
                  Id: "container",
                  Mounts: mounted
                    ? [{ Source: "/fixture/linux-x64", Destination: "/run/lando/helper", RW: false }]
                    : [],
                }
              : request.method === "POST"
                ? { Id: control ? "control" : "exec" }
                : { Running: false, ExitCode: request.path === "/exec/control/json" ? 3 : 7 },
          ),
        };
      }),
    stream: (request) =>
      Stream.unwrap(
        Effect.gen(function* () {
          requests.push(request);
          request.onResponseHead?.();
          if (request.stdin !== undefined) {
            const stdin = request.stdin;
            yield* Effect.promise(async () => {
              for await (const bytes of stdin) {
                input.push(bytes);
                if (bytes[0] === 1) break;
              }
            });
          }
          return Stream.make(frame("out\0\n"), frame("err\n", 2));
        }),
      ),
  };
  return {
    api,
    requests,
    input,
    options: { api, ctx, helperTarget, resolveContainerHelper: () => Effect.succeed(helper) },
  };
};

test("encodes bounded DATA frames and distinct logical EOF, signal, and resize frames", () => {
  const bytes = Uint8Array.from({ length: 65_537 }, (_, index) => index % 256);
  const frames = [...execDataFrames(bytes)];
  expect(frames.map((frame) => new DataView(frame.buffer).getUint32(1))).toEqual([65_536, 1]);
  expect(Buffer.concat(frames.map((frame) => frame.subarray(5)))).toEqual(Buffer.from(bytes));
  expect([...execEofFrame()]).toEqual([1, 0, 0, 0, 0]);
  const signal = new AbortController();
  signal.abort("SIGINT");
  expect([...execSignalFrame(signal.signal)]).toEqual([2, 0, 0, 0, 1, 2]);
  expect([...execSignalFrame(undefined)]).toEqual([2, 0, 0, 0, 1, 15]);
  // RESIZE carries big-endian uint16 columns then rows.
  expect([...(execResizeFrame({ columns: 121, rows: 43 }) ?? [])]).toEqual([3, 0, 0, 0, 4, 0, 121, 0, 43]);
  expect(execResizeFrame({ columns: 0, rows: 43 })).toBeUndefined();
  expect(execResizeFrame({ columns: 121, rows: 65_536 })).toBeUndefined();
  expect(terminalSizeArgument(undefined)).toBe("80x24");
  expect(terminalSizeArgument({ columns: 0, rows: 0 })).toBe("80x24");
  expect(terminalSizeArgument({ columns: 132, rows: 43 })).toBe("132x43");
});

test("preserves exact output and exit status with no stdin", async () => {
  const f = fixture();
  const chunks = await Effect.runPromise(
    Stream.runCollect(supervisedExecStream(plan, target, { command: ["payload"] }, f.options)),
  );
  expect(chunks).toEqual([
    { kind: "stdout", chunk: new TextEncoder().encode("out\0\n") },
    { kind: "stderr", chunk: new TextEncoder().encode("err\n") },
    { exitCode: 7 },
  ]);
  expect(f.input).toEqual([execEofFrame()]);
});

test("fails before payload creation when the mounted helper is absent", async () => {
  const f = fixture(false);
  const result = await Effect.runPromise(
    Stream.runCollect(supervisedExecStream(plan, target, { command: ["payload"] }, f.options)).pipe(
      Effect.flip,
    ),
  );
  expect(result._tag).toBe("ServiceExecError");
  expect(result.remediation).toContain("lando start");
  expect(f.requests.map((request) => request.method)).toEqual(["GET"]);
});

test.each([
  ["absent", { status: 404, body: JSON.stringify({ message: "no such container" }) }],
  ["exited", { status: 200, body: JSON.stringify({ Id: "container", State: { Status: "exited" } }) }],
] as const)("reports a service whose container is %s as not running", async (containerState, inspect) => {
  const f = fixture();
  const requests: EngineHttpRequest[] = [];
  const result = await Effect.runPromise(
    Stream.runCollect(
      supervisedExecStream(
        plan,
        target,
        { command: ["payload"] },
        {
          ...f.options,
          api: {
            ...f.api,
            request: (request) =>
              Effect.sync(() => {
                requests.push(request);
                return inspect;
              }),
          },
        },
      ),
    ).pipe(Effect.flip),
  );
  expect(result).toBeInstanceOf(ServiceExecError);
  if (!(result instanceof ServiceExecError)) return;
  expect(result.details).toEqual({ containerState });
  expect(result.remediation).toContain("lando start");
  expect(requests.map((request) => request.method)).toEqual(["GET"]);
});

test("preserves provider failure tags and remediation", async () => {
  const f = fixture();
  const failure = new ProviderUnavailableError({ ...ctx, operation: "exec", message: "Offline" });
  const result = await Effect.runPromise(
    Stream.runCollect(
      supervisedExecStream(
        plan,
        target,
        { command: ["payload"] },
        {
          ...f.options,
          api: { ...f.api, request: () => Effect.fail(failure) },
        },
      ),
    ).pipe(Effect.flip),
  );
  expect(result).toBe(failure);
});

test("sends byte-exact DATA followed by logical EOF while retaining control attachment", async () => {
  const f = fixture();
  const payload = new Uint8Array([0, 255, 10, 13, 1, 2]);
  const stdinStream = {
    async *[Symbol.asyncIterator]() {
      yield payload;
    },
  };
  await Effect.runPromise(
    Stream.runDrain(supervisedExecStream(plan, target, { command: ["payload"], stdinStream }, f.options)),
  );
  expect(f.input).toEqual([...execDataFrames(payload), execEofFrame()]);
});

test("a disconnected attach the engine never accepted preserves its error and proves the exec never ran", async () => {
  const f = fixture();
  const failure = new ProviderUnavailableError({ ...ctx, operation: "exec", message: "Disconnected" });
  const api = {
    ...f.api,
    stream: () => Stream.fail(failure),
  };
  const result = await Effect.runPromise(
    Stream.runDrain(supervisedExecStream(plan, target, { command: ["payload"] }, { ...f.options, api })).pipe(
      Effect.flip,
    ),
  );
  expect(result).toBe(failure);
  // No response head means the start was never accepted; the single inspection reports no pid.
  expect(f.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
    "GET /containers/lando-exec-supervision--web/json",
    "POST /containers/container/exec",
    "GET /exec/exec/json",
  ]);
});

test("a disconnected attach after an accepted start confirms the executor stopped", async () => {
  const f = fixture();
  const failure = new ProviderUnavailableError({ ...ctx, operation: "exec", message: "Disconnected" });
  const api = {
    ...f.api,
    stream: (request: EngineHttpRequest) => {
      f.requests.push(request);
      if (request.path === "/exec/control/start") {
        request.onResponseHead?.();
        return Stream.empty;
      }
      request.onResponseHead?.();
      return Stream.fail(failure);
    },
  };
  const result = await Effect.runPromise(
    Stream.runDrain(supervisedExecStream(plan, target, { command: ["payload"] }, { ...f.options, api })).pipe(
      Effect.flip,
    ),
  );
  expect(result).toBe(failure);
  expect(f.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
    "GET /containers/lando-exec-supervision--web/json",
    "POST /containers/container/exec",
    "POST /exec/exec/start",
    "POST /containers/container/exec",
    "POST /exec/control/start",
    "GET /exec/control/json",
    "GET /exec/exec/json",
  ]);
});

test("supervision inspects the container, runs the helper payload, and observes the exit", async () => {
  const supervised = fixture();
  await Effect.runPromise(
    Effect.scoped(
      Stream.runDrain(dispatchExecStream(plan, target, { command: ["payload"] }, supervised.options)),
    ),
  );
  expect(supervised.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
    "GET /containers/lando-exec-supervision--web/json",
    "POST /containers/container/exec",
    "POST /exec/exec/start",
    "GET /exec/exec/json",
  ]);
});

test("refuses exec before dispatch when the observed container no longer matches the pin", async () => {
  const f = fixture();
  const result = await Effect.runPromiseExit(
    Effect.scoped(
      Stream.runDrain(
        dispatchExecStream(
          plan,
          { ...target, expectedContainerId: "previous-container" },
          { command: ["payload"] },
          f.options,
        ),
      ),
    ),
  );
  expect(result._tag).toBe("Failure");
  expect(f.requests.map(({ method }) => method)).toEqual(["GET"]);
});

test("supervised exec leaves umask compensation to the helper without a probe exec", async () => {
  const f = fixture();
  await Effect.runPromise(
    Effect.scoped(
      Stream.runDrain(
        dispatchExecStream(
          plan,
          { ...target, expectedContainerId: "container" },
          { command: ["payload", "a b"] },
          f.options,
        ),
      ),
    ),
  );
  expect(
    f.requests.filter((request) => request.path.endsWith("/exec")).map((request) => request.body),
  ).toEqual([
    expect.objectContaining({
      Cmd: [
        "/run/lando/helper/lando-container-helper",
        "exec-run",
        "--nonce",
        expect.stringMatching(/^[a-f0-9]{32}$/u),
        "--umask-if-zero",
        "0022",
        "--",
        "payload",
        "a b",
      ],
    }),
  ]);
});

test.each([
  { signal: "SIGINT", output: Stream.empty },
  { signal: "SIGTERM", output: Stream.empty },
  { signal: "SIGTERM", output: Stream.make(frame("unfinished").subarray(0, 10)) },
])("cancellation with $signal joins the same exec before interruption", async ({ signal, output }) => {
  const f = fixture();
  const started = Deferred.makeUnsafe<void>();
  const cancelled = Deferred.makeUnsafe<void>();
  const controller = new AbortController();
  const api: EngineHttpApi = {
    ...f.api,
    stream: (request) =>
      Stream.unwrap(
        Effect.gen(function* () {
          request.onResponseHead?.();
          yield* Deferred.succeed(started, undefined);
          if (request.stdin === undefined) throw new TypeError("Missing control input");
          const stdin = request.stdin;
          yield* Effect.promise(async () => {
            for await (const bytes of stdin) {
              f.input.push(bytes);
              if (bytes[0] === 2) Deferred.doneUnsafe(cancelled, Effect.void);
            }
          }).pipe(Effect.forkScoped);
          yield* Deferred.await(cancelled);
          return output;
        }),
      ).pipe(Stream.scoped),
  };
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const child = yield* Stream.runDrain(
        supervisedExecStream(
          plan,
          target,
          { command: ["payload"], signal: controller.signal },
          { ...f.options, api },
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      controller.abort(signal);
      return yield* Fiber.await(child);
    }),
  );
  expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true);
  expect(await Effect.runPromise(Deferred.isDone(cancelled))).toBe(true);
  expect(f.input.at(-1)).toEqual(execSignalFrame(controller.signal));
});

// The preflight inspection's run; a restart keeps the container id and starts a new run.
const running = { Status: "running", Running: true, StartedAt: "2026-12-18T10:00:00Z" };
const containerAfterExit = {
  "started again": {
    status: 200,
    state: { ...running, StartedAt: "2026-12-18T10:00:05Z" },
    restarts: 0,
    observed: "running",
  },
  "restart counted": { status: 200, state: running, restarts: 1, observed: "running" },
  restarting: {
    status: 200,
    state: { Status: "restarting", Restarting: true },
    restarts: 0,
    observed: "restarting",
  },
  exited: {
    status: 200,
    state: { Status: "exited", Running: false },
    restarts: 0,
    observed: "exited",
  },
  absent: { status: 404, state: undefined, restarts: 0, observed: "absent" },
  unchanged: { status: 200, state: running, restarts: 0, observed: "running" },
} as const;
const execInspectAfterEof = {
  "session not found": {
    status: 404,
    body: JSON.stringify({ message: "no exec session with ID exec found" }),
  },
  "session error": {
    status: 500,
    body: JSON.stringify({ message: "retrieving exec session: no such exec session" }),
  },
  "still running": { status: 200, body: JSON.stringify({ Running: true, ExitCode: 0 }) },
} as const;

type ExecInspectAnswer = { readonly status: number; readonly body: string };

const restartFixture = (
  execInspect: ExecInspectAnswer | (() => ExecInspectAnswer),
  after: (typeof containerAfterExit)[keyof typeof containerAfterExit],
  namedPipe: boolean,
) => {
  const requests: string[] = [];
  let containerInspections = 0;
  const api: EngineHttpApi = {
    ...(namedPipe ? { execAttachNeedsInspectCompletion: true } : {}),
    request: (request) =>
      Effect.sync(() => {
        requests.push(`${request.method} ${request.path}`);
        if (request.path === "/exec/exec/json")
          return typeof execInspect === "function" ? execInspect() : execInspect;
        if (request.path === "/exec/control/json")
          return { status: 200, body: JSON.stringify({ Running: false, ExitCode: 3 }) };
        if (request.method === "POST") {
          const control = Schema.is(Schema.Struct({ Cmd: Schema.Array(Schema.String) }))(request.body)
            ? request.body.Cmd[1] === "exec-signal"
            : false;
          return { status: 200, body: JSON.stringify({ Id: control ? "control" : "exec" }) };
        }
        const preflight = containerInspections++ === 0;
        if (!preflight && after.status === 404) return { status: 404, body: "{}" };
        return {
          status: 200,
          body: JSON.stringify({
            Id: "container",
            State: preflight ? running : after.state,
            RestartCount: preflight ? 0 : after.restarts,
            Mounts: [{ Source: "/fixture/linux-x64", Destination: "/run/lando/helper", RW: false }],
          }),
        };
      }),
    stream: (request) =>
      Stream.suspend(() => {
        request.onResponseHead?.();
        if (request.path === "/exec/control/start") return Stream.empty;
        const output = Stream.make(frame("started\n"));
        // A named-pipe attach need not end when the exec does; completion comes from inspection.
        return namedPipe ? output.pipe(Stream.concat(Stream.never)) : output;
      }),
  };
  return {
    requests,
    options: { api, ctx, helperTarget, resolveContainerHelper: () => Effect.succeed(helper) },
  };
};

const restartRows = Object.entries(execInspectAfterEof).flatMap(([inspection, execInspect]) =>
  Object.entries(containerAfterExit).map(([container, after]) => ({
    inspection,
    execInspect,
    container,
    after,
  })),
);

describe.each([
  { transport: "attach EOF", namedPipe: false },
  { transport: "named-pipe completion poll", namedPipe: true },
])("$transport", ({ namedPipe }) => {
  // A named-pipe poll keeps polling an exec that reports running, so only a lost session reaches it;
  // the run evidence itself is shared with the attach path, so one ended run proves the wiring.
  const rows = namedPipe
    ? restartRows.filter(
        (row) =>
          row.inspection === "session not found" &&
          (row.container === "started again" || row.container === "unchanged"),
      )
    : restartRows;

  test.each(rows.filter((row) => row.container !== "unchanged"))(
    "an exec whose container run ended ($container) reports SIGKILL when its session is $inspection",
    async ({ execInspect, after }) => {
      const f = restartFixture(execInspect, after, namedPipe);
      const chunks = await Effect.runPromise(
        Stream.runCollect(supervisedExecStream(plan, target, { command: ["payload"] }, f.options)),
      );
      expect(chunks).toEqual([
        { kind: "stdout", chunk: new TextEncoder().encode("started\n") },
        { exitCode: 137, containerEnded: { state: after.observed } },
      ]);
      // No cancellation ran: the exec's end was observed.
      expect(f.requests.filter((request) => request.startsWith("POST /containers/"))).toHaveLength(1);
    },
  );

  test.each(rows.filter((row) => row.container === "unchanged"))(
    "an exec whose container run continues keeps the failure when its session is $inspection",
    async ({ execInspect, after, inspection }) => {
      const f = restartFixture(execInspect, after, namedPipe);
      const exit = await Effect.runPromiseExit(
        Stream.runCollect(supervisedExecStream(plan, target, { command: ["payload"] }, f.options)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isSuccess(exit)) return;
      const failures = exit.cause.reasons.flatMap((reason) =>
        Cause.isFailReason(reason) ? [reason.error] : Cause.isDieReason(reason) ? [reason.defect] : [],
      );
      // The payload's own failure; the cancellation that follows may add its cleanup failure.
      expect(failures[0]).toMatchObject({
        _tag: "ServiceExecError",
        message:
          inspection === "still running"
            ? "Podman exec stream ended while the command was still running."
            : "provider-docker failed to inspect an exec session.",
      });
    },
  );
});

test("cancelling an exec Docker reports as running waits until it has stopped", async () => {
  // Docker sends a null exit code until the exec exits.
  const answers = [
    ...Array.from({ length: 3 }, () => ({ Running: true, ExitCode: null, Pid: 42 })),
    { Running: false, ExitCode: 137, Pid: 42 },
  ];
  let inspections = 0;
  const f = restartFixture(
    () => ({ status: 200, body: JSON.stringify(answers[Math.min(inspections++, answers.length - 1)]) }),
    containerAfterExit.unchanged,
    false,
  );
  const exit = await Effect.runPromiseExit(
    Stream.runCollect(supervisedExecStream(plan, target, { command: ["payload"] }, f.options)),
  );
  expect(Exit.isFailure(exit) && exit.cause.reasons.map((reason) => reason._tag)).toEqual(["Fail"]);
  expect(inspections).toBe(answers.length);
});

test.each(Object.entries(containerAfterExit))(
  "an engine-reported SIGKILL carries containerEnded when the container run ended (%s)",
  async (container, after) => {
    const f = restartFixture(
      { status: 200, body: JSON.stringify({ Running: false, ExitCode: 137 }) },
      after,
      false,
    );
    const chunks = await Effect.runPromise(
      Stream.runCollect(supervisedExecStream(plan, target, { command: ["payload"] }, f.options)),
    );
    expect(chunks).toEqual([
      { kind: "stdout", chunk: new TextEncoder().encode("started\n") },
      container === "unchanged"
        ? { exitCode: 137 }
        : { exitCode: 137, containerEnded: { state: after.observed } },
    ]);
  },
);
