import { beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { type Socket, createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { Deferred, Duration, Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import {
  makeHttpDockerApiClient,
  makeSocketDockerApiClient,
  resetDockerApiPrefixCache,
} from "../src/docker/api-client.ts";
import type { EngineApiClient, EngineHttpRequest } from "../src/engine-api.ts";
import {
  CurrentEngineDiagnosis,
  findSilentEngine,
  makeEngineDiagnosis,
  makeEngineLiveness,
  whileEngineAnswers,
} from "../src/engine-liveness.ts";
import { makePodmanApiClient } from "../src/podman/api-client.ts";
import { connectSocket, socketHttpConnection } from "../src/transport.ts";

const ctx = { providerId: "test", remediation: "Start the test engine.", env: {} };
const listing: EngineHttpRequest = { method: "GET", path: "/containers/json?all=true" };

beforeEach(resetDockerApiPrefixCache);

const onTestClock = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestClock.layer())));

/** A ping script: `undefined` never answers, a number is the HTTP status. The last entry repeats. */
const pings = (script: ReadonlyArray<number | undefined | "refused">) => {
  const sent: number[] = [];
  let aborted = 0;
  return {
    sent,
    aborted: () => aborted,
    liveness: makeEngineLiveness({
      engine: "Docker",
      endpoint: crypto.randomUUID(),
      ping: (signal: AbortSignal) => {
        const answer = script[Math.min(sent.length, script.length - 1)];
        sent.push(sent.length);
        if (answer === "refused") return Promise.reject(new Error("connect ECONNREFUSED"));
        if (answer !== undefined) return Promise.resolve({ status: answer });
        signal.addEventListener("abort", () => aborted++);
        return new Promise<never>(() => undefined);
      },
    }),
  };
};

test.each([["silent", undefined] as const, ["gateway error", 503] as const])(
  "an engine whose pings are %s fails the request after 60 seconds, not before",
  async (_name, answer) => {
    const engine = pings([answer]);
    let released = false;
    const { early, error } = await onTestClock(
      Effect.gen(function* () {
        const hung = Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              released = true;
            }),
          ),
        );
        const fiber = yield* whileEngineAnswers(hung, engine.liveness, ctx, listing).pipe(
          Effect.flip,
          Effect.forkChild,
        );
        yield* TestClock.adjust("59 seconds");
        const early = fiber.pollUnsafe();
        yield* TestClock.adjust("1 second");
        return { early, error: yield* Fiber.join(fiber) };
      }),
    );
    expect(early).toBeUndefined();
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error).toMatchObject({
      providerId: "test",
      message: "Docker stopped answering: no reply for 60 seconds while listing containers.",
    });
    expect(error.remediation).toContain("lando doctor");
    expect(engine.sent).toHaveLength(3);
    expect(released).toBe(true);
    if (answer === undefined) expect(engine.aborted()).toBe(3);
  },
);

test.each([200, 403, 404])("a slow request succeeds late while pings answer HTTP %d", async (status) => {
  const engine = pings([status]);
  const value = await onTestClock(
    Effect.gen(function* () {
      const fiber = yield* whileEngineAnswers(
        Effect.sleep("20 minutes").pipe(Effect.as("done")),
        engine.liveness,
        ctx,
        listing,
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("20 minutes");
      return yield* Fiber.join(fiber);
    }),
  );
  expect(value).toBe("done");
  // One check every 30 seconds, not a stream of pings.
  expect(engine.sent.length).toBeGreaterThanOrEqual(39);
  expect(engine.sent.length).toBeLessThanOrEqual(40);
});

test("a refused or closed ping is never a missed one", async () => {
  // Two misses, then a closed connection: never three misses in a row.
  const engine = pings([undefined, undefined, "refused", undefined, undefined, "refused"]);
  const value = await onTestClock(
    Effect.gen(function* () {
      const fiber = yield* whileEngineAnswers(
        Effect.sleep("10 minutes").pipe(Effect.as("done")),
        engine.liveness,
        ctx,
        listing,
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 minutes");
      return yield* Fiber.join(fiber);
    }),
  );
  expect(value).toBe("done");
  expect(engine.sent.length).toBeGreaterThan(6);
});

test("a request answered within 30 seconds never pings", async () => {
  const engine = pings([200]);
  await onTestClock(
    Effect.gen(function* () {
      const fiber = yield* whileEngineAnswers(Effect.sleep("29 seconds"), engine.liveness, ctx, listing).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("10 minutes");
      yield* Fiber.join(fiber);
    }),
  );
  expect(engine.sent).toEqual([]);
});

test("missed pings only count in a row", async () => {
  // Two misses and a recovery, twice, then three misses.
  const engine = pings([undefined, undefined, 200, undefined, undefined, 200, undefined]);
  const { early, error } = await onTestClock(
    Effect.gen(function* () {
      const fiber = yield* whileEngineAnswers(Effect.never, engine.liveness, ctx, listing).pipe(
        Effect.flip,
        Effect.forkChild,
      );
      // 30 + 2 x 10 to each recovery, then 30 + 3 x 10 of silence.
      yield* TestClock.adjust("159 seconds");
      const early = fiber.pollUnsafe();
      yield* TestClock.adjust("1 second");
      return { early, error: yield* Fiber.join(fiber) };
    }),
  );
  expect(early).toBeUndefined();
  expect(error.message).toContain("no reply for 60 seconds");
  expect(engine.sent).toHaveLength(9);
});

const failAfter = Effect.fnUntraced(function* (engine: ReturnType<typeof pings>, seconds: number) {
  const fiber = yield* whileEngineAnswers(Effect.never, engine.liveness, ctx, listing).pipe(
    Effect.flip,
    Effect.forkChild,
  );
  yield* TestClock.adjust(`${seconds - 1} seconds`);
  expect(fiber.pollUnsafe()).toBeUndefined();
  yield* TestClock.adjust("1 second");
  return yield* Fiber.join(fiber);
});

test("the next request to an engine just found silent fails on one more missed ping", async () => {
  const engine = pings([undefined]);
  await onTestClock(
    Effect.gen(function* () {
      yield* failAfter(engine, 60);
      expect((yield* failAfter(engine, 10)).message).toContain("stopped answering");
      expect((yield* failAfter(engine, 10)).message).toContain("stopped answering");
    }),
  );
});

test("an answered ping, an answered request, or a minute's gap restores the full wait", async () => {
  const engine = pings([undefined, undefined, undefined, 200, undefined]);
  await onTestClock(
    Effect.gen(function* () {
      yield* failAfter(engine, 60);
      // The first ping is answered at once, then a full 60 seconds of silence follows.
      yield* failAfter(engine, 60);
      yield* whileEngineAnswers(Effect.void, engine.liveness, ctx, listing);
      yield* failAfter(engine, 60);
      yield* TestClock.adjust("60 seconds");
      yield* failAfter(engine, 60);
    }),
  );
});

test("a hung request inside a finalizer is released", async () => {
  const engine = pings([undefined]);
  const messages: string[] = [];
  await onTestClock(
    Effect.gen(function* () {
      const cleanup = whileEngineAnswers(Effect.never, engine.liveness, ctx, {
        method: "DELETE",
        path: "/containers/helper?force=true",
      }).pipe(
        Effect.catch((error) => Effect.sync(() => messages.push(error.message))),
        Effect.asVoid,
      );
      const fiber = yield* Effect.scoped(Effect.acquireRelease(Effect.void, () => cleanup)).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("60 seconds");
      yield* Fiber.join(fiber);
    }),
  );
  expect(messages).toEqual([
    "Docker stopped answering: no reply for 60 seconds while removing a container. The change may still have happened.",
  ]);
});

test("a provider's own advice replaces the general one", async () => {
  const error = await onTestClock(
    Effect.gen(function* () {
      const fiber = yield* whileEngineAnswers(
        Effect.never,
        pings([undefined]).liveness,
        { ...ctx, silentRemediation: "Run `lando setup`." },
        listing,
      ).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("60 seconds");
      return yield* Fiber.join(fiber);
    }),
  );
  expect(error.remediation).toBe("Run `lando setup`.");
});

test.each([
  ["POST", "/containers/create?name=web", "creating a container", true],
  ["POST", "/libpod/containers/web/wait?condition=stopped", "waiting for a container to exit", false],
  ["PUT", "/containers/web/archive?path=%2F", "copying files into a container", true],
  ["GET", "/images/ghcr.io%2Flando%2Fphp%3A8/json", "reading an image", false],
  ["POST", "/commit?container=x", "handling a request from Lando", true],
] as const)("%s %s is reported as %s", async (method, path, action, uncertain) => {
  const error = await onTestClock(
    Effect.gen(function* () {
      const fiber = yield* whileEngineAnswers(Effect.never, pings([undefined]).liveness, ctx, {
        method,
        path,
      }).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("60 seconds");
      return yield* Fiber.join(fiber);
    }),
  );
  expect(error.message).toBe(
    `Docker stopped answering: no reply for 60 seconds while ${action}.${uncertain ? " The change may still have happened." : ""}`,
  );
});

const transports = ["podman", "docker-unix", "docker-http", "docker-npipe"] as const;
type Transport = (typeof transports)[number];

type EngineCalls = Required<Pick<EngineApiClient, "request" | "stream">>;

interface FakeEngine {
  readonly client: EngineCalls;
  /** A second client for the same engine. */
  readonly another: () => EngineCalls;
  /** Request lines in arrival order, one connection each. */
  readonly lines: string[];
  readonly open: Set<Socket>;
  /** Resolves once `count` requests have arrived. */
  readonly arrived: (count: number) => Effect.Effect<void>;
  readonly allClosed: Effect.Effect<void>;
}

const withEngine = async <A>(
  transport: Transport,
  answer: (path: string, socket: Socket) => void,
  body: (engine: FakeEngine) => Effect.Effect<A, unknown>,
): Promise<A> => {
  const root = await mkdtemp(join(tmpdir(), "lando-liveness-"));
  const endpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\lando-liveness-${crypto.randomUUID()}`
      : join(root, "engine.sock");
  const lines: string[] = [];
  const open = new Set<Socket>();
  const watchers = new Set<() => void>();
  const changed = () => {
    for (const watcher of watchers) watcher();
  };
  const until = (done: () => boolean) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          const watcher = () => {
            if (!done()) return;
            watchers.delete(watcher);
            resolve();
          };
          watchers.add(watcher);
          watcher();
        }),
    );
  const server = createServer((socket) => {
    open.add(socket);
    socket.on("error", () => undefined);
    socket.once("close", () => {
      open.delete(socket);
      changed();
    });
    socket.once("data", (data) => {
      const [method, path = ""] = data.toString().split(" ");
      lines.push(`${method} ${path}`);
      answer(path, socket);
      changed();
    });
  });
  await new Promise<void>((resolve) =>
    transport === "docker-http" ? server.listen(0, "127.0.0.1", resolve) : server.listen(endpoint, resolve),
  );
  const address = server.address();
  const makeClient = (): EngineApiClient => {
    switch (transport) {
      case "podman":
        return makePodmanApiClient(endpoint, ctx);
      case "docker-unix":
        return makeSocketDockerApiClient(endpoint, ctx, { env: {} });
      case "docker-http":
        if (address === null || typeof address === "string") throw new TypeError("Expected TCP address");
        return makeHttpDockerApiClient(`http://127.0.0.1:${address.port}`, { kind: "plain" }, ctx, {
          env: {},
        });
      case "docker-npipe":
        return makeSocketDockerApiClient("\\\\.\\pipe\\test", ctx, { env: {} }, async () => {
          const socket = createConnection({ path: endpoint });
          await connectSocket(socket);
          return socketHttpConnection(socket);
        });
    }
  };
  const calls = (): EngineCalls => {
    const { request, stream } = makeClient();
    if (request === undefined || stream === undefined) throw new TypeError("Expected both engine calls");
    return { request, stream };
  };
  try {
    return await onTestClock(
      body({
        client: calls(),
        another: calls,
        lines,
        open,
        arrived: (count) => until(() => lines.length >= count),
        allClosed: until(() => open.size === 0),
      }),
    );
  } finally {
    for (const socket of open) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
};

const reply = (socket: Socket, body: string) =>
  socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);

/** Three 10-second pings, each allowed to reach the engine before its limit passes. */
const missThreePings = Effect.fnUntraced(function* (engine: FakeEngine, before: number) {
  for (let ping = 1; ping <= 3; ping++) {
    yield* engine.arrived(before + ping);
    yield* TestClock.adjust("10 seconds");
  }
});

const engineName = (transport: Transport) => (transport === "podman" ? "Podman" : "Docker");

test.each([...transports])(
  "%s reports an engine that never answers and closes its connections",
  (transport) =>
    withEngine(
      transport,
      () => undefined,
      (engine) =>
        Effect.gen(function* () {
          const fiber = yield* engine.client.request(listing).pipe(Effect.flip, Effect.forkChild);
          yield* engine.arrived(1);
          yield* TestClock.adjust("30 seconds");
          yield* missThreePings(engine, 1);
          const error = yield* Fiber.join(fiber);
          expect(error.message).toBe(
            `${engineName(transport)} stopped answering: no reply for 60 seconds while listing containers.`,
          );
          expect(engine.lines.slice(1)).toEqual(["GET /_ping", "GET /_ping", "GET /_ping"]);
          yield* engine.allClosed;
        }),
    ),
);

test.each([...transports])(
  "%s waits for a slow answer from an engine that answers pings",
  async (transport) => {
    let slow: Socket | undefined;
    await withEngine(
      transport,
      (path, socket) => {
        if (path === "/_ping") reply(socket, "OK");
        else slow = socket;
      },
      (engine) =>
        Effect.gen(function* () {
          const fiber = yield* engine.client
            .request({ method: "DELETE", path: "/volumes/large" })
            .pipe(Effect.forkChild);
          yield* engine.arrived(1);
          for (let check = 1; check <= 5; check++) {
            yield* TestClock.adjust("30 seconds");
            yield* engine.arrived(1 + check);
            // The ping's own connection has closed again, so its answer has been read.
            while (engine.open.size > 1) yield* Effect.promise(() => Bun.sleep(1));
          }
          if (slow !== undefined) reply(slow, "late");
          expect((yield* Fiber.join(fiber)).body).toBe("late");
        }),
    );
  },
);

test.each([...transports])("%s reports an engine that dies after the response head", (transport) =>
  withEngine(
    transport,
    (path, socket) => {
      if (path !== "/_ping") socket.write("HTTP/1.1 200 OK\r\nContent-Length: 32\r\n\r\n");
    },
    (engine) =>
      Effect.gen(function* () {
        const fiber = yield* engine.client.request(listing).pipe(Effect.flip, Effect.forkChild);
        yield* engine.arrived(1);
        yield* TestClock.adjust("30 seconds");
        yield* missThreePings(engine, 1);
        expect((yield* Fiber.join(fiber)).message).toContain("stopped answering");
        yield* engine.allClosed;
      }),
  ),
);

test.each([...transports])(
  "%s tells an engine that closes the connection apart from one that stopped answering",
  (transport) =>
    withEngine(
      transport,
      (_path, socket) => socket.end(),
      (engine) =>
        Effect.gen(function* () {
          const error = yield* engine.client.request(listing).pipe(Effect.flip);
          expect(error).toBeInstanceOf(ProviderUnavailableError);
          expect(error.message).toBe("Container runtime response ended before HTTP headers.");
          expect(engine.lines).toHaveLength(1);
        }),
    ),
);

test("clients of one engine share that it was found silent", () =>
  withEngine(
    "docker-unix",
    () => undefined,
    (engine) =>
      Effect.gen(function* () {
        const first = yield* engine.client.request(listing).pipe(Effect.flip, Effect.forkChild);
        yield* engine.arrived(1);
        yield* TestClock.adjust("30 seconds");
        yield* missThreePings(engine, 1);
        yield* Fiber.join(first);
        const second = yield* engine.another().request(listing).pipe(Effect.flip, Effect.forkChild);
        yield* engine.arrived(6);
        yield* TestClock.adjust("10 seconds");
        expect((yield* Fiber.join(second)).message).toContain("Docker stopped answering");
      }),
  ));

test("a request after a silent diagnosis still waits its full minute", async () => {
  const engine = pings([undefined]);
  const waiting = whileEngineAnswers(Effect.never, engine.liveness, ctx, listing);
  await onTestClock(
    Effect.gen(function* () {
      const diagnosis = yield* findSilentEngine(waiting).pipe(
        Effect.provideService(CurrentEngineDiagnosis, makeEngineDiagnosis(Duration.seconds(5))),
        Effect.forkChild,
      );
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.join(diagnosis))?.message).toBe("Docker did not answer within 5 seconds.");
      const request = yield* waiting.pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("59 seconds");
      expect(request.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(request)).message).toContain("no reply for 60 seconds");
    }),
  );
});

test("a request waiting on another request's hung version negotiation keeps its own clock", () =>
  withEngine(
    "docker-unix",
    () => undefined,
    (engine) =>
      Effect.gen(function* () {
        const owner = yield* engine.client.request(listing).pipe(Effect.flip, Effect.forkChild);
        yield* engine.arrived(1);
        yield* TestClock.adjust("5 seconds");
        const waiter = yield* engine.client
          .request({ method: "GET", path: "/volumes" })
          .pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust("25 seconds");
        yield* engine.arrived(2);
        yield* TestClock.adjust("5 seconds");
        yield* engine.arrived(3);
        yield* TestClock.adjust("5 seconds");
        yield* engine.arrived(4);
        yield* TestClock.adjust("5 seconds");
        yield* engine.arrived(5);
        yield* TestClock.adjust("5 seconds");
        yield* engine.arrived(6);
        yield* TestClock.adjust("5 seconds");
        yield* engine.arrived(7);
        yield* TestClock.adjust("5 seconds");
        expect((yield* Fiber.join(owner)).message).toContain("while listing containers");
        expect(waiter.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("5 seconds");
        expect((yield* Fiber.join(waiter)).message).toContain("while listing volumes");
      }),
  ));

test.each([...transports])("%s reports a stream whose response head never arrives", (transport) =>
  withEngine(
    transport,
    () => undefined,
    (engine) =>
      Effect.gen(function* () {
        const fiber = yield* engine.client
          .stream({ method: "GET", path: "/containers/web/logs?follow=true" })
          .pipe(Stream.runDrain, Effect.flip, Effect.forkChild);
        yield* engine.arrived(1);
        yield* TestClock.adjust("30 seconds");
        yield* missThreePings(engine, 1);
        expect((yield* Fiber.join(fiber)).message).toContain("while reading container logs");
        yield* engine.allClosed;
      }),
  ),
);

test("a stream is left alone once its response head arrives", async () => {
  let logs: Socket | undefined;
  await withEngine(
    "docker-unix",
    (path, socket) => {
      if (path === "/_ping") return;
      logs = socket;
      socket.write("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n");
    },
    (engine) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const fiber = yield* engine.client
          .stream({
            method: "GET",
            path: "/containers/web/logs?follow=true",
            onResponseHead: () => Deferred.doneUnsafe(started, Effect.void),
          })
          .pipe(Stream.decodeText(), Stream.mkString, Effect.forkChild);
        yield* Deferred.await(started);
        yield* Effect.promise(() => Bun.sleep(5));
        yield* TestClock.adjust("1 hour");
        logs?.end("first line after an hour\n");
        expect(yield* Fiber.join(fiber)).toBe("first line after an hour\n");
        expect(engine.lines).toHaveLength(1);
      }),
  );
});
