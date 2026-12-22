import { expect, test } from "bun:test";
import { type RequestListener, createServer } from "node:http";
import {
  brotliCompressSync,
  constants,
  createGzip,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from "node:zlib";
import { Duration, Effect, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { RequestPolicy, layer, layerWith } from "../src/live.ts";

const transports = ["fetch", "direct"] as const;

/** Serve on loopback until the test ends, then drop every connection, finished or not. */
const listen = async (handler: RequestListener) => {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected TCP listener");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    [Symbol.dispose]: () => {
      server.closeAllConnections();
      server.close();
    },
  };
};

/** Provide the real client; a connection target selects the direct transport. */
const provideClient =
  (transport: (typeof transports)[number], origin: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(layerWith()),
      Effect.provideService(
        RequestPolicy,
        transport === "direct" ? { connectionTarget: { address: "127.0.0.1", origin } } : {},
      ),
    );

test.each([
  { encoding: "gzip", bytes: gzipSync("decoded-body") },
  { encoding: "deflate", bytes: deflateSync("decoded-body") },
  { encoding: "br", bytes: brotliCompressSync("decoded-body") },
  { encoding: "zstd", bytes: zstdCompressSync("decoded-body") },
])(
  "streams $encoding before EOF and destroys the compressed socket on scope close",
  async ({ encoding, bytes }) => {
    // Given a compressed chunk on a connection that deliberately never reaches EOF.
    const closed = Promise.withResolvers<void>();
    using server = await listen((_request, response) => {
      response.on("close", () => closed.resolve());
      response.writeHead(200, { "content-encoding": encoding });
      response.write(bytes);
    });
    // When the consumer takes one decoded chunk rather than buffering the body.
    const chunks = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.get(`${server.origin}/`).pipe(Effect.timeout(Duration.millis(1000)));
        return yield* Stream.runCollect(response.stream.pipe(Stream.take(1)));
      }).pipe(Effect.provide(layerWith())),
    );
    await closed.promise;
    // Then decompression emits before EOF and cancellation closes the source socket.
    expect(new TextDecoder().decode(new Uint8Array(Array.from(chunks).flatMap((chunk) => [...chunk])))).toBe(
      "decoded-body",
    );
  },
);

test.each([...transports])("%s decodes a flushed part of a member that is still open", async (transport) => {
  // Given a gzip member whose first part is flushed and whose end is never sent.
  using server = await listen((_request, response) => {
    response.writeHead(200, { "content-encoding": "gzip" });
    const encoder = createGzip();
    encoder.pipe(response);
    encoder.write("first part");
    encoder.flush(constants.Z_SYNC_FLUSH);
  });
  // When the consumer asks for one chunk, then it holds the flushed part.
  const chunks = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(`${server.origin}/`);
      return yield* Stream.runCollect(response.stream.pipe(Stream.take(1)));
    }).pipe(Effect.timeout(Duration.seconds(2)), provideClient(transport, server.origin)),
  );
  expect(Buffer.concat(Array.from(chunks)).toString()).toBe("first part");
});

test.each(
  transports.flatMap((transport) =>
    (["unread", "stalled read"] as const).map((state) => ({ transport, state })),
  ),
)("$transport scope close destroys an encoded socket with a body $state", async ({ transport, state }) => {
  // Given an encoded response whose body never starts.
  const closed = Promise.withResolvers<void>();
  using server = await listen((_request, response) => {
    response.on("close", () => closed.resolve());
    response.writeHead(200, { "content-encoding": "gzip" });
    response.flushHeaders();
  });
  // When the scope closes with the body untouched or its first read pending.
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = HttpClient.withScope(yield* HttpClient.HttpClient);
        const response = yield* client.get(`${server.origin}/`);
        if (state === "stalled read")
          yield* Stream.runDrain(response.stream).pipe(Effect.timeoutOption(Duration.millis(50)));
        return response;
      }).pipe(provideClient(transport, server.origin)),
    ),
  );
  // Then the socket closes while the response is still retained.
  await closed.promise;
  expect(response.status).toBe(200);
});

test.each([...transports])(
  "%s fails and closes the socket when open encoded data is corrupt",
  async (transport) => {
    // Given corrupt gzip data on a connection the server never ends.
    const closed = Promise.withResolvers<void>();
    using server = await listen((_request, response) => {
      response.on("close", () => closed.resolve());
      response.writeHead(200, { "content-encoding": "gzip" });
      response.write("not gzip data");
    });
    // When the body is read, then the read fails without waiting for the end of the body.
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.get(`${server.origin}/`);
        return yield* Effect.flip(Stream.runDrain(response.stream));
      }).pipe(Effect.timeout(Duration.seconds(2)), provideClient(transport, server.origin)),
    );
    expect(error.reason.cause).toMatchObject({ message: expect.stringContaining("incomplete or corrupt") });
    await closed.promise;
  },
);

test("follows a redirect whose encoded body stalls", async () => {
  // Given a redirect that sends part of a gzip body and never finishes it.
  const stalled = Promise.withResolvers<void>();
  using server = await listen((request, response) => {
    if (request.url === "/final") {
      response.end("arrived");
      return;
    }
    response.on("close", () => stalled.resolve());
    response.writeHead(302, { location: "/final", "content-encoding": "gzip" });
    response.write(gzipSync("moved").subarray(0, 5));
  });
  // When the client follows it, then the final body arrives and the stalled socket closes.
  const body = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(`${server.origin}/`);
      return yield* response.text;
    }).pipe(Effect.timeout(Duration.seconds(2)), Effect.provide(layerWith())),
  );
  expect(body).toBe("arrived");
  await stalled.promise;
});

test.each([false, true])(
  "destroys the loopback fetch socket on scope release with body consumed=%s",
  async (consume) => {
    // Given a real endpoint that sends headers and one chunk, but never completes.
    const closed = Promise.withResolvers<void>();
    using server = await listen((_request, response) => {
      response.on("close", () => closed.resolve());
      response.writeHead(200, { "x-status": "ready" });
      response.write("first chunk");
    });
    // When a caller takes only headers or a single chunk, then releases the scope.
    const response = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* HttpClient.HttpClient;
          const scoped = HttpClient.withScope(client);
          const response = yield* scoped.get(`${server.origin}/`).pipe(Effect.timeout(Duration.millis(1000)));
          if (consume) yield* Stream.runDrain(response.stream.pipe(Stream.take(1)));
          return response;
        }).pipe(Effect.provide(layerWith())),
      ),
    );
    await closed.promise;
    // Then scope release closes the socket before EOF, with the response still retained (not GC).
    expect(response.status).toBe(200);
  },
);

test("carries method and headers and streams the response bytes", async () => {
  // Given a loopback endpoint that echoes request metadata and body bytes.
  const seen: { method: string; token: string | null }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      seen.push({ method: request.method, token: request.headers.get("x-token") });
      return new Response(new Uint8Array([0, 1, 254, 255]));
    },
  });
  try {
    // When an explicit method/header request is streamed to completion.
    const chunks = await Effect.runPromise(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const response = yield* client.execute(
          HttpClientRequest.put(server.url.href, {
            headers: { "x-token": "test" },
          }),
        );
        return yield* Stream.runCollect(response.stream);
      }).pipe(Effect.provide(layer)),
    );
    // Then the adapter preserves metadata and binary bytes without text conversion.
    expect(seen).toEqual([{ method: "PUT", token: "test" }]);
    expect(Array.from(chunks).flatMap((chunk) => [...chunk])).toEqual([0, 1, 254, 255]);
  } finally {
    server.stop(true);
  }
});
