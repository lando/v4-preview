import { expect, test } from "bun:test";
import { Socket } from "node:net";
import { identityRedactor } from "@lando/sdk/command-result";
import { ProviderUnavailableError, ServiceExecError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { ExecChunk } from "@lando/sdk/services";
import { DateTime, Deferred, Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { makeProviderDataPlane } from "../src/data-plane.ts";
import type { EngineHttpApi } from "../src/engine-api.ts";
import { engineApiFailure } from "../src/engine-errors.ts";
import { exec, execStream } from "../src/podman/exec-transport.ts";
import { makeSocketHttpClient, socketHttpConnection } from "../src/transport.ts";
import { installNonCompensatingExecUmask } from "./support/exec-umask.ts";
import { FakeEngine } from "./support/fake-engine.ts";

const fixture = () => {
  const ctx = { providerId: "lando", remediation: "Run lando doctor.", env: {} } as const;
  const app = AppId.make("attach-reset");
  const service = ServiceName.make("app");
  const provider = ProviderId.make("lando");
  const metadata = {
    source: "exec-attach-reset.test.ts",
    resolvedAt: DateTime.makeUnsafe("2026-10-13T00:00:00Z"),
    runtime: 4 as const,
  };
  const plan: AppPlan = {
    id: app,
    name: "attach-reset",
    slug: "attach-reset",
    root: AbsolutePath.make("/tmp/attach-reset"),
    provider,
    metadata,
    routes: [],
    stores: [],
    fileSync: [],
    extensions: {},
    services: {
      [service]: {
        name: service,
        type: "compose",
        provider,
        artifact: { kind: "ref", ref: "alpine:3.20" },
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
  };
  const request: EngineHttpApi["request"] = (input) =>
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

test("preserves stdout and exit zero when the attach socket resets in the response tick", async () => {
  // Given
  const { ctx, plan, target, request } = fixture();
  const frame = attachFrame(1, "1\n");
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
  const api: EngineHttpApi = {
    request,
    stream: (input) =>
      Stream.fromAsyncIterable(client.stream(input), (cause) =>
        engineApiFailure(ctx, "podman-api", input, cause),
      ),
  };
  installNonCompensatingExecUmask(api);
  const stdinStream = {
    async *[Symbol.asyncIterator]() {
      yield new Uint8Array([1]);
    },
  };
  // When
  const result = await Effect.runPromise(
    exec(plan, target, { command: ["head", "-n", "1"], stdinStream }, { api, ctx }),
  );
  // Then
  expect(result).toEqual({ stdout: "1\n", stderr: "", exitCode: 0 });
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
