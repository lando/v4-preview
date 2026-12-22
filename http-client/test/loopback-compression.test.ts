import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { type AddressInfo, createServer } from "node:net";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { Cause, Duration, Effect, Result, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import { makeWireResponse, strictDecodingFetch } from "../src/content-decoding.ts";
import { RequestPolicy, layer } from "../src/live.ts";
import { NetworkTrust } from "../src/network-trust.ts";
import { transportFailure } from "../src/transport-failure.ts";

const decoded = new TextEncoder().encode("decoded-body");
const encodings = [
  { encoding: "gzip", bytes: gzipSync(decoded) },
  { encoding: "deflate", bytes: deflateSync(decoded) },
  { encoding: "br", bytes: brotliCompressSync(decoded) },
  { encoding: "identity", bytes: decoded },
  { encoding: "unknown", bytes: decoded },
] as const;

for (const explicitNoProxy of [false, true]) {
  // Both Bun fetch and node:http reject mapped IPv6 sockets on Windows with EADDRNOTAVAIL.
  test.skipIf(process.platform === "win32" && explicitNoProxy).each([...encodings])(
    `decodes $encoding like Bun fetch with explicitNoProxy=${explicitNoProxy}`,
    async ({ encoding, bytes }) => {
      // Given compressed wire bytes and unchanged content headers at a local endpoint.
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () =>
          new Response(bytes, {
            headers: {
              "content-encoding": encoding,
              "content-length": String(bytes.length),
              "x-retained": "yes",
            },
          }),
      });
      const url = explicitNoProxy ? `http://[::ffff:127.0.0.1]:${server.port}/` : server.url.href;
      try {
        const baseline = await fetch(url, {
          signal: AbortSignal.timeout(1000),
          proxy: false,
        });
        const expected = new Uint8Array(await baseline.arrayBuffer());
        // When the production fetch selects loopback or explicit NO_PROXY bypass.
        const actual = await Effect.runPromise(
          Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient;
            const response = yield* client.get(url).pipe(Effect.timeout(Duration.millis(1000)));
            const chunks = yield* Stream.runCollect(response.stream);
            return { bytes: Array.from(chunks).flatMap((chunk) => [...chunk]), headers: response.headers };
          }).pipe(
            Effect.provide(layer),
            Effect.provideService(NetworkTrust, {
              proxy: { http: "http://unreachable.invalid:3128", noProxy: explicitNoProxy ? ["*"] : [] },
              caPems: [],
              trustHost: true,
            }),
          ),
        );
        // Then decoded bytes match fetch while original wire headers remain visible.
        expect(actual.bytes).toEqual([...expected]);
        expect(actual.bytes).toEqual([...decoded]);
        for (const name of ["content-encoding", "content-length", "x-retained"] as const) {
          expect<string | undefined>(actual.headers[name]).toBe(baseline.headers.get(name) ?? undefined);
        }
      } finally {
        server.stop(true);
      }
    },
  );
}

for (const bytes of [new Uint8Array(), new Uint8Array([255, 255, 255, 255])]) {
  test.each(["gzip", "deflate", "br"])(
    `bounds invalid/empty %s body with ${bytes.length} wire bytes`,
    async (encoding) => {
      // Given an empty or malformed encoded response with a finite wire body.
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () =>
          new Response(bytes, {
            headers: { "content-encoding": encoding },
          }),
      });
      try {
        const baseline = await fetch(server.url, {
          signal: AbortSignal.timeout(1000),
          proxy: false,
        })
          .then((response) => response.arrayBuffer())
          .then(
            (body) => ({ ok: true, bytes: [...new Uint8Array(body)] }),
            () => ({ ok: false, bytes: [] }),
          );
        // When the production stream attempts decoding within its timeout budget.
        const result = await Effect.runPromise(
          Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient;
            const response = yield* client.get(server.url.href).pipe(Effect.timeout(Duration.millis(1000)));
            return yield* Stream.runCollect(response.stream);
          }).pipe(Effect.provide(layer), Effect.result),
        );
        // Then completion/failure matches fetch, and a decoder failure is not a timeout.
        expect(Result.isSuccess(result)).toBe(baseline.ok);
        if (Result.isSuccess(result)) {
          expect(Array.from(result.success).flatMap((chunk) => [...chunk])).toEqual(baseline.bytes);
        } else {
          expect(result.failure._tag).not.toBe("TimeoutError");
          expect(baseline.ok).toBe(false);
        }
      } finally {
        server.stop(true);
      }
    },
  );
}

interface WireReply {
  readonly head: string;
  readonly body: Uint8Array;
  readonly framing: "content-length" | "chunked" | "premature";
}

/** Serve exact wire bytes, so framing and compressed data can disagree. */
const withWireReply = async <A>(
  { head, body, framing }: WireReply,
  use: (origin: string, requests: ReadonlyArray<string>) => Promise<A>,
): Promise<A> => {
  const requests: string[] = [];
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", (request) => {
      requests.push(request.toString("latin1"));
      const lines = `${head}\r\nConnection: close\r\n`;
      if (framing === "chunked") {
        socket.write(`${lines}Transfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n`);
        socket.write(body);
        socket.end("\r\n0\r\n\r\n");
        return;
      }
      const promised = framing === "premature" ? body.length + 100 : body.length;
      socket.write(`${lines}Content-Length: ${promised}\r\n\r\n`);
      socket.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

/** GET through the real client; a connection target selects the direct transport. */
const readBody = (
  origin: string,
  transport: "fetch" | "direct",
  headers: Readonly<Record<string, string>> = {},
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const response = yield* client.get(`${origin}/`, { headers });
      return new Uint8Array(yield* response.arrayBuffer);
    }).pipe(
      Effect.timeout(Duration.seconds(5)),
      Effect.provide(layer),
      Effect.provideService(
        RequestPolicy,
        transport === "direct" ? { connectionTarget: { address: "127.0.0.1", origin } } : {},
      ),
      Effect.sandbox,
      Effect.result,
    ),
  );

/** The transport cause of a failed body read. */
const bodyFailure = (result: Awaited<ReturnType<typeof readBody>>): unknown => {
  if (Result.isSuccess(result)) throw new Error(`expected a failure, read ${result.success.length} bytes`);
  const error = Cause.findErrorOption(result.failure);
  if (error._tag === "None" || !HttpClientError.isHttpClientError(error.value))
    throw new Error(`expected an HttpClientError: ${Cause.pretty(result.failure)}`);
  return error.value.reason.cause;
};

const transports = ["fetch", "direct"] as const;
// Incompressible, so a cut lands in data the decoder has not produced yet.
const document = new TextEncoder().encode(`services:\n  # ${randomBytes(40_000).toString("hex")}\n`);
const codings = [
  { name: "gzip", encoding: "gzip", wire: gzipSync(document) },
  { name: "zlib deflate", encoding: "deflate", wire: deflateSync(document) },
  { name: "raw deflate", encoding: "deflate", wire: deflateRawSync(document) },
  { name: "br", encoding: "br", wire: brotliCompressSync(document) },
  { name: "zstd", encoding: "zstd", wire: zstdCompressSync(document) },
] as const;
const everyCoding = transports.flatMap((transport) => codings.map((coding) => ({ transport, ...coding })));

test.each(
  everyCoding.flatMap((coding) =>
    (["content-length", "chunked"] as const).map((framing) => ({ ...coding, framing })),
  ),
)(
  "$transport rejects a $name body cut short under valid $framing framing",
  async ({ transport, encoding, wire, framing }) => {
    for (const body of [wire.subarray(0, wire.length >> 1), wire.subarray(0, -1)]) {
      const head = `HTTP/1.1 200 OK\r\nContent-Encoding: ${encoding}`;
      const result = await withWireReply({ head, body, framing }, (origin) => readBody(origin, transport));
      const cause = bodyFailure(result);
      expect(transportFailure(cause).reason).toBe("transport");
      expect(cause).toMatchObject({
        message: expect.stringContaining(`the ${encoding} response body is incomplete or corrupt`),
      });
    }
  },
);

test.each(everyCoding)("$transport decodes a complete $name body", async ({ transport, encoding, wire }) => {
  const head = `HTTP/1.1 200 OK\r\nContent-Encoding: ${encoding}`;
  const result = await withWireReply({ head, body: wire, framing: "chunked" }, (origin) =>
    readBody(origin, transport),
  );
  expect(Result.getOrThrow(result)).toEqual(document);
});

test.each(everyCoding.filter(({ encoding }) => encoding === "gzip" || encoding === "zstd"))(
  "$transport decodes every member of a concatenated $name body",
  async ({ transport, encoding, wire }) => {
    const head = `HTTP/1.1 200 OK\r\nContent-Encoding: ${encoding}`;
    const body = Buffer.concat([wire, wire]);
    const result = await withWireReply({ head, body, framing: "chunked" }, (origin) =>
      readBody(origin, transport),
    );
    expect(Result.getOrThrow(result)).toEqual(new Uint8Array(Buffer.concat([document, document])));
  },
);

test.each(everyCoding)(
  "$transport rejects extra bytes after a complete $name body",
  async ({ transport, encoding, wire }) => {
    const head = `HTTP/1.1 200 OK\r\nContent-Encoding: ${encoding}`;
    const body = Buffer.concat([wire, Buffer.from("junk")]);
    const result = await withWireReply({ head, body, framing: "chunked" }, (origin) =>
      readBody(origin, transport),
    );
    expect(bodyFailure(result)).toMatchObject({
      message: expect.stringContaining(`the ${encoding} response body is incomplete or corrupt`),
    });
  },
);

test.each(everyCoding)(
  "$transport reports a dropped connection, not corrupt data, for a $name body",
  async ({ transport, encoding, wire }) => {
    const head = `HTTP/1.1 200 OK\r\nContent-Encoding: ${encoding}`;
    for (const body of [wire.subarray(0, wire.length >> 1), new Uint8Array()]) {
      const result = await withWireReply({ head, body, framing: "premature" }, (origin) =>
        readBody(origin, transport),
      );
      expect(transportFailure(bodyFailure(result))).toEqual({
        reason: "connection-reset",
        transportCode: "ECONNRESET",
      });
    }
  },
);

test.each(everyCoding)("$transport accepts an empty $name body", async ({ transport, encoding }) => {
  const head = `HTTP/1.1 200 OK\r\nContent-Encoding: ${encoding}`;
  const result = await withWireReply({ head, body: new Uint8Array(), framing: "chunked" }, (origin) =>
    readBody(origin, transport),
  );
  expect(Result.getOrThrow(result)).toHaveLength(0);
});

// A stored block may leave any value in its padding bits, so raw DEFLATE can start like a zlib header.
const zlibLookalike = Uint8Array.of(0x08, 0x01, 0x00, 0xfe, 0xff, 0x41, 0x03, 0x00);

test.each([...transports])("%s decodes raw deflate that starts like a zlib header", async (transport) => {
  const head = "HTTP/1.1 200 OK\r\nContent-Encoding: deflate";
  const result = await withWireReply({ head, body: zlibLookalike, framing: "chunked" }, (origin) =>
    readBody(origin, transport),
  );
  expect(new TextDecoder().decode(Result.getOrThrow(result))).toBe("A");
});

test.each([
  { name: "zlib", wire: deflateSync("A") },
  { name: "raw", wire: deflateRawSync("A") },
  { name: "zlib-like raw", wire: zlibLookalike },
])("tells $name deflate apart when it arrives one byte at a time", async ({ wire }) => {
  const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      for (const byte of wire) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const headers = new Headers({ "content-encoding": "deflate" });
  expect(await makeWireResponse(body, { status: 200, headers, url: "http://127.0.0.1/" }).text()).toBe("A");
});

const gzipped = gzipSync(document);
const stacked = brotliCompressSync(gzipped);
test.each(
  transports.flatMap((transport) =>
    [
      { encoding: "x-gzip", body: gzipped, expected: document },
      { encoding: "GZIP", body: gzipped, expected: document },
      { encoding: "identity, gzip", body: gzipped, expected: document },
      { encoding: "gzip, br", body: stacked, expected: stacked },
      { encoding: "gzip, unknown", body: gzipped, expected: gzipped },
      { encoding: "unknown", body: gzipped, expected: gzipped },
    ].map((input) => ({ transport, ...input })),
  ),
)(
  "$transport undoes $encoding only when it names one known coding",
  async ({ transport, encoding, body, expected }) => {
    const head = `HTTP/1.1 200 OK\r\nContent-Encoding: ${encoding}`;
    const result = await withWireReply({ head, body, framing: "content-length" }, (origin) =>
      readBody(origin, transport),
    );
    expect(Result.getOrThrow(result)).toEqual(new Uint8Array(expected));
  },
);

test("offers Bun's default encodings and keeps a caller's Accept-Encoding", async () => {
  const reply = { head: "HTTP/1.1 200 OK", body: document, framing: "content-length" } as const;
  const offered = (headers?: Readonly<Record<string, string>>) =>
    withWireReply(reply, async (origin, requests) => {
      if (headers === undefined) await fetch(`${origin}/`, { proxy: false });
      else await readBody(origin, "fetch", headers);
      return requests.map((request) => /^accept-encoding: *(.*)\r$/imu.exec(request)?.[1]);
    });
  const bunDefault = await offered();
  expect(bunDefault).toEqual([expect.stringContaining("gzip")]);
  expect(await offered({})).toEqual(bunDefault);
  expect(await offered({ "accept-encoding": "identity" })).toEqual(["identity"]);
});

test.each([
  { status: 200, statusText: "Fine By Me" },
  { status: 618, statusText: "Rate Limited" },
])("keeps status $status, wire headers, and URL on a decoded response", async ({ status, statusText }) => {
  const head = [
    `HTTP/1.1 ${status} ${statusText}`,
    "Content-Encoding: gzip",
    "Set-Cookie: a=1",
    "Set-Cookie: b=2",
  ].join("\r\n");
  await withWireReply({ head, body: gzipped, framing: "content-length" }, async (origin) => {
    const response = await strictDecodingFetch(fetch)(`${origin}/file?q=1`, { proxy: false });
    expect(response.status).toBe(status);
    expect(response.statusText).toBe(statusText);
    expect(response.url).toBe(`${origin}/file?q=1`);
    expect(response.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("content-length")).toBe(String(gzipped.length));
    expect(await response.bytes()).toEqual(document);
  });
});

test.each([
  { method: "HEAD", status: 200 },
  { method: "GET", status: 204 },
  { method: "GET", status: 205 },
  { method: "GET", status: 304 },
])("keeps the null body of an encoded $method $status", async ({ method, status }) => {
  const head = `HTTP/1.1 ${status} Bodyless\r\nContent-Encoding: gzip`;
  await withWireReply({ head, body: new Uint8Array(), framing: "content-length" }, async (origin) => {
    const init = { method, proxy: false } as const;
    const plain = await fetch(origin, init);
    const response = await strictDecodingFetch(fetch)(origin, init);
    expect(response.status).toBe(status);
    expect(response.body === null).toBe(plain.body === null);
    expect(await response.text()).toBe("");
  });
});
