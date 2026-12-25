import { expect, test } from "bun:test";
import { Socket } from "node:net";
import { identityRedactor } from "@lando/sdk/command-result";
import { ProviderUnavailableError, ServiceExecError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { ExecChunk } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { makeProviderDataPlane } from "../src/data-plane.ts";
import type { EngineHttpApi } from "../src/engine-api.ts";
import { engineApiFailure } from "../src/engine-errors.ts";
import { makeEngineLiveness, whileEngineAnswers } from "../src/engine-liveness.ts";
import { exec, execStream } from "../src/podman/exec-transport.ts";
import { makeSocketHttpClient, socketHttpConnection } from "../src/transport.ts";
import { FakeEngine } from "./support/fake-engine.ts";

const fixture = () => {
  const ctx = { providerId: "lando", remediation: "Run lando doctor.", env: {} } as const;
  const app = AppId.make("attach-reset");
  const service = ServiceName.make("app");
  const provider = ProviderId.make("lando");
  const plan: AppPlan = makeAppPlanFixture({
    id: app,
    name: "attach-reset",
    slug: "attach-reset",
    root: AbsolutePath.make("/tmp/attach-reset"),
    provider,
    services: {
      [service]: makeServicePlanFixture({
        name: service,
        type: "compose",
        provider,
        artifact: { kind: "ref", ref: "alpine:3.20" },
      }),
    },
  });
  const request: NonNullable<EngineHttpApi["request"]> = (input) =>
    Effect.succeed({
      status: 200,
      body: JSON.stringify(input.method === "POST" ? { Id: "exec-1" } : { Running: false, ExitCode: 0 }),
    });
  return { ctx, plan, target: { app, service }, request };
};

const attachFrame = (kind: 1 | 2, text: string) => {
  const payload = new TextEncoder().encode(text);
  const frame = new Uint8Array(8 + payload.byteLength);
  frame[0] = kind;
  new DataView(frame.buffer).setUint32(4, payload.byteLength);
  frame.set(payload, 8);
  return frame;
};

// An attach whose socket resets right after delivering `frame`, as when the engine drops the stream.
const resettingAttach = (
  ctx: ReturnType<typeof fixture>["ctx"],
  request: NonNullable<EngineHttpApi["request"]>,
  frame: Uint8Array,
): EngineHttpApi => {
  const client = makeSocketHttpClient({
    apiPrefix: "/v6.0.0",
    connect: async () => {
      const socket = new Socket();
      const connection = socketHttpConnection(socket);
      return {
        ...connection,
        write: (data: string | Uint8Array) => {
          if (typeof data !== "string") return;
          queueMicrotask(() => {
            socket.emit("data", new TextEncoder().encode("HTTP/1.1 101 UPGRADED\r\n\r\n"));
            socket.emit("data", frame);
            socket.emit("error", Object.assign(new Error("peer reset"), { code: "ECONNRESET" }));
            socket.emit("close");
          });
        },
        end: () => {},
      };
    },
  });
  return {
    request,
    stream: (input) =>
      Stream.fromAsyncIterable(client.stream(input), (cause) =>
        engineApiFailure(ctx, "podman-api", input, cause),
      ),
  };
};

const oneStdinByte = () => ({
  async *[Symbol.asyncIterator]() {
    yield new Uint8Array([1]);
  },
});

test("preserves stdout and exit zero when the attach socket resets in the response tick", async () => {
  // Given
  const { ctx, plan, target, request } = fixture();
  const api = resettingAttach(ctx, request, attachFrame(1, "1\n"));
  // When
  const result = await Effect.runPromise(
    exec(plan, target, { command: ["head", "-n", "1"], stdinStream: oneStdinByte() }, { api, ctx }),
  );
  // Then
  expect(result).toEqual({ stdout: "1\n", stderr: "", exitCode: 0 });
});

test.each([
  { ended: { state: "running" } as const, outcome: "containerEnded" },
  { ended: undefined, outcome: "unavailable" },
] as const)("an attach reset the engine cannot report on asks the container: $outcome", async ({ ended }) => {
  // Given
  const { ctx, plan, target, request } = fixture();
  const api = resettingAttach(
    ctx,
    (input) =>
      input.method === "GET" && input.path === "/exec/exec-1/json"
        ? Effect.succeed({ status: 404, body: JSON.stringify({ message: "no such exec session" }) })
        : request(input),
    attachFrame(1, "partial\n"),
  );
  // When
  const result = await Effect.runPromise(
    execStream(
      plan,
      target,
      { command: ["cat"], stdinStream: oneStdinByte() },
      { api, ctx, instanceEnded: Effect.succeed(ended) },
    ).pipe(Stream.runCollect, Effect.result, Effect.scoped),
  );
  // Then
  if (ended === undefined) {
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure") expect(result.failure).toBeInstanceOf(ProviderUnavailableError);
    return;
  }
  expect(result._tag).toBe("Success");
  if (result._tag === "Success")
    expect(result.success.at(-1)).toEqual({ exitCode: 137, containerEnded: { state: "running" } });
});

test("an engine-reported SIGKILL carries the observed state only when the container run ended", async () => {
  const { ctx, plan, target, request } = fixture();
  const execInspection =
    (body: object): NonNullable<EngineHttpApi["request"]> =>
    (input) =>
      input.method === "GET" && input.path === "/exec/exec-1/json"
        ? Effect.succeed({ status: 200, body: JSON.stringify(body) })
        : request(input);
  let asked = 0;
  let ended: { readonly state: "running" } | undefined;
  const instanceEnded = Effect.sync(() => {
    asked += 1;
    return ended;
  });
  const run = (exitCode: number) =>
    Effect.runPromise(
      Effect.scoped(
        Stream.runCollect(
          execStream(
            plan,
            target,
            { command: ["example"], raw: true },
            {
              api: {
                request: execInspection({ Running: false, ExitCode: exitCode }),
                stream: () => Stream.empty,
              },
              ctx,
              instanceEnded,
            },
          ),
        ),
      ),
    );

  // The container keeps running the same run: SIGKILL came from the command itself.
  const normal = await run(137);
  expect(normal).toEqual([{ exitCode: 137 }]);
  expect(asked).toBe(1);

  // The container started a new run: the provider observed the run end.
  ended = { state: "running" };
  const containerEnded = await run(137);
  expect(containerEnded).toEqual([{ exitCode: 137, containerEnded: { state: "running" } }]);
  expect(asked).toBe(2);

  // Only SIGKILL asks the container whether its run ended.
  await run(0);
  expect(asked).toBe(2);
});

test("an unanswered completion inspection asks the container and attaches its observed state", async () => {
  const { ctx, plan, target, request } = fixture();
  let asked = 0;
  const proved = await Effect.runPromise(
    Effect.scoped(
      Stream.runCollect(
        execStream(
          plan,
          target,
          { command: ["example"], raw: true },
          {
            api: {
              request: (input) =>
                input.method === "GET" && input.path === "/exec/exec-1/json"
                  ? Effect.succeed({
                      status: 404,
                      body: JSON.stringify({ message: "no such exec session" }),
                    })
                  : request(input),
              stream: () => Stream.empty,
            },
            ctx,
            instanceEnded: Effect.sync(() => {
              asked += 1;
              return { state: "exited" as const };
            }),
          },
        ),
      ),
    ),
  );
  expect(proved).toEqual([{ exitCode: 137, containerEnded: { state: "exited" } }]);
  expect(asked).toBe(1);
});

test.each([
  { section: "header", bytes: 5, expectedBytes: 8 },
  { section: "payload", bytes: 10, expectedBytes: 12 },
] as const)("rejects an incomplete attach $section at EOF after delivering complete output", async (tail) => {
  const { ctx, plan, target, request } = fixture();
  const complete = attachFrame(1, "seen\n");
  const partial = attachFrame(2, "lost").subarray(0, tail.bytes);
  const api: EngineHttpApi = {
    request,
    stream: () => Stream.make(complete, partial),
  };
  const received: ExecChunk[] = [];

  const result = await Effect.runPromise(
    execStream(plan, target, { command: ["example"], raw: true }, { api, ctx }).pipe(
      Stream.runForEach((chunk) => Effect.sync(() => received.push(chunk))),
      Effect.result,
      Effect.scoped,
    ),
  );

  expect(received).toEqual([{ kind: "stdout", chunk: new TextEncoder().encode("seen\n") }]);
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure).toBeInstanceOf(ServiceExecError);
  expect(result.failure).toMatchObject({
    remediation: expect.any(String),
    details: { framePart: tail.section, receivedBytes: tail.bytes, expectedBytes: tail.expectedBytes },
  });
});

test("reassembles a frame split across its header and payload before returning the exit code", async () => {
  const { ctx, plan, target, request } = fixture();
  const frame = attachFrame(1, "split\n");
  const api: EngineHttpApi = {
    request,
    stream: () => Stream.make(frame.subarray(0, 5), frame.subarray(5, 10), frame.subarray(10)),
  };
  const result = await Effect.runPromise(
    exec(plan, target, { command: ["example"], raw: true }, { api, ctx }),
  );
  expect(result).toEqual({ stdout: "split\n", stderr: "", exitCode: 0 });
});

test("a caller abort while a partial attach frame is buffered remains cancellation", async () => {
  const { ctx, plan, target, request } = fixture();
  const controller = new AbortController();
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      const api: EngineHttpApi = {
        request,
        stream: () =>
          Stream.make(attachFrame(1, "unfinished").subarray(0, 10)).pipe(
            Stream.concat(Stream.fromEffect(Deferred.succeed(waiting, undefined)).pipe(Stream.drain)),
            Stream.concat(Stream.never),
          ),
      };
      const fiber = yield* exec(
        plan,
        target,
        { command: ["example"], raw: true, signal: controller.signal },
        {
          api,
          ctx,
        },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(waiting);
      controller.abort();
      return yield* Fiber.await(fiber);
    }),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure")
    expect(result.cause.reasons.map((reason) => reason._tag)).toEqual(["Interrupt"]);
});

test("named-pipe completion cannot turn a stalled partial frame into an exit code", async () => {
  const { ctx, plan, target, request } = fixture();
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const waiting = yield* Deferred.make<void>();
      const api: EngineHttpApi = {
        request,
        execAttachNeedsInspectCompletion: true,
        stream: (input) =>
          Stream.suspend(() => {
            input.onResponseHead?.(101);
            return Stream.make(attachFrame(1, "unfinished").subarray(0, 10)).pipe(
              Stream.concat(Stream.fromEffect(Deferred.succeed(waiting, undefined)).pipe(Stream.drain)),
              Stream.concat(Stream.never),
            );
          }),
      };
      const fiber = yield* exec(plan, target, { command: ["example"], raw: true }, { api, ctx }).pipe(
        Effect.flip,
        Effect.forkChild,
      );
      yield* Deferred.await(waiting);
      yield* TestClock.adjust("1 second");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result).toBeInstanceOf(ServiceExecError);
  expect(result).toMatchObject({ details: { framePart: "payload", receivedBytes: 10, expectedBytes: 18 } });
});

test.each([
  { silentPolls: 1, outcome: "keeps the command's exit code" },
  { silentPolls: 2, outcome: "fails" },
])("$silentPolls silent completion poll(s) in a row $outcome", async ({ silentPolls }) => {
  const { ctx, plan, target, request } = fixture();
  let polls = 0;
  const silent = makeEngineLiveness({
    engine: "Podman",
    endpoint: crypto.randomUUID(),
    ping: () => new Promise<never>(() => undefined),
  });
  const api: EngineHttpApi = {
    execAttachNeedsInspectCompletion: true,
    request: (input) =>
      input.path === "/exec/exec-1/json" && ++polls <= silentPolls
        ? whileEngineAnswers(Effect.never, silent, ctx, input)
        : request(input),
    stream: (input) =>
      Stream.suspend(() => {
        input.onResponseHead?.(101);
        return Stream.concat(Stream.make(attachFrame(1, "done\n")), Stream.never);
      }),
  };
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* exec(plan, target, { command: ["example"], raw: true }, { api, ctx }).pipe(
        Effect.result,
        Effect.forkChild,
      );
      for (let second = 0; second < 125; second++) yield* TestClock.adjust("1 second");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  if (silentPolls === 1) expect(result).toMatchObject({ success: { stdout: "done\n", exitCode: 0 } });
  else
    expect(result).toMatchObject({
      failure: { message: expect.stringContaining("Podman stopped answering") },
    });
});

test("an ephemeral command attach rejects a truncated frame rather than returning its exit code", async () => {
  const engine = new FakeEngine({ exitCode: 0 });
  engine.feeds.set(
    "container.attach",
    Stream.make(attachFrame(1, "seen"), attachFrame(2, "lost").subarray(0, 10)),
  );
  const provider = makeProviderDataPlane({
    providerId: "test",
    api: engine.api,
    capabilities: { volumeSnapshot: "none" },
    redactor: identityRedactor,
  });
  const received: ExecChunk[] = [];
  const failure = await Effect.runPromise(
    provider.runStream({ image: "alpine:3.20", command: ["example"] }).pipe(
      Stream.runForEach((chunk) => Effect.sync(() => received.push(chunk))),
      Effect.flip,
      Effect.scoped,
    ),
  );
  expect(received).toEqual([{ kind: "stdout", chunk: new TextEncoder().encode("seen") }]);
  expect(failure).toBeInstanceOf(ProviderUnavailableError);
  expect(failure).toMatchObject({
    operation: "run.attach",
    details: { framePart: "payload", receivedBytes: 10, expectedBytes: 12 },
  });
});
