import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { type Socket, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConnectionOptions } from "node:tls";
import { makeRedactionService } from "@lando/redaction/service";
import { normalizeNamedPipePath } from "@lando/sdk/engine-placement";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect, Stream } from "effect";
import {
  DOCKER_API_PREFIX,
  makeDockerApiClient,
  makeSocketDockerApiClient,
  makeSocketTransportClient,
  makeTcpTransportClient,
  resetDockerApiPrefixCache,
} from "../src/docker/api-client.ts";
import { DOCKER_API_PREFERRED_VERSION } from "../src/docker/api-version.ts";
import { ContainerTransportError, type SocketHttpConnection } from "../src/transport.ts";

const SOCKET = { kind: "socket" } as const;

const ctx = {
  providerId: "custom-docker",
  remediation: "Start the custom engine.",
  env: {},
  get redactor() {
    return Effect.runSync(fixtureRedaction.forProfile("secrets"));
  },
} as const;
let fixtureRedaction = makeRedactionService();

beforeEach(() => {
  fixtureRedaction = makeRedactionService();
  resetDockerApiPrefixCache();
});
afterEach(() => {
  resetDockerApiPrefixCache();
});

const connection = (
  writes: Array<string | Uint8Array>,
  response = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}",
): SocketHttpConnection => ({
  async *[Symbol.asyncIterator]() {
    yield new TextEncoder().encode(response);
  },
  write: (data) => {
    writes.push(data);
  },
  end: () => {},
  destroy: () => {},
});

const answering = (response: string) =>
  makeSocketDockerApiClient("/var/run/docker.sock", ctx, undefined, async () => connection([], response));

const requestOf = (client: ReturnType<typeof makeDockerApiClient>) => {
  if (client.request === undefined) throw new TypeError("Expected request client");
  return client.request;
};

/** Runs an engine on a real socket. `onConnection` plays the engine's side of each one. */
const withEngine = async <A>(
  onConnection: (socket: Socket) => void,
  use: (input: {
    readonly request: ReturnType<typeof requestOf>;
    readonly open: ReadonlySet<Socket>;
  }) => Promise<A>,
): Promise<A> => {
  const root = await mkdtemp(join(tmpdir(), "lando-docker-api-"));
  const endpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\lando-docker-api-${crypto.randomUUID()}`
      : join(root, "engine.sock");
  const open = new Set<Socket>();
  const server = createServer((socket) => {
    open.add(socket);
    socket.on("error", () => undefined);
    socket.once("close", () => open.delete(socket));
    onConnection(socket);
  });
  await new Promise<void>((resolve) => server.listen(endpoint, resolve));
  try {
    return await use({
      request: requestOf(makeSocketDockerApiClient(endpoint, ctx, { env: { DOCKER_API_VERSION: "1.43" } })),
      open,
    });
  } finally {
    for (const socket of open) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
};

/** Calls `respond` with the body once every byte its Content-Length announced has arrived. */
const onRequest = (socket: Socket, respond: (body: Buffer) => void): void => {
  const chunks: Buffer[] = [];
  let received = 0;
  let expected: number | undefined;
  socket.on("data", (chunk: Buffer) => {
    chunks.push(chunk);
    received += chunk.length;
    if (expected === undefined) {
      const head = Buffer.concat(chunks);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      const length = /^content-length: (\d+)$/imu.exec(head.subarray(0, end).toString())?.[1];
      expected = end + 4 + Number(length ?? 0);
    }
    if (received < expected) return;
    const message = Buffer.concat(chunks);
    respond(message.subarray(message.indexOf("\r\n\r\n") + 4));
  });
};

describe("Docker API client", () => {
  test("redacts runtime-registered values in a response that is not HTTP", async () => {
    // Given
    const canary = "opaque-response-canary-1261";
    Effect.runSync(fixtureRedaction.registerValues([canary]));
    const request = requestOf(answering(`engine said ${canary}\r\n\r\n`));
    // When
    const failure = await Effect.runPromise(request({ method: "GET", path: "/info" }).pipe(Effect.flip));
    // Then
    expect(failure).toBeInstanceOf(ProviderInternalError);
    expect(failure.details).toBe("engine said [redacted]");
    expect(failure.message).not.toContain(canary);
    expect(failure.operation).toBe("docker-api");
    expect(failure.providerId).toBe(ctx.providerId);
  });

  test.each([
    [
      "a failed info request",
      "500 Internal Server Error",
      `{"message":"engine said opaque-info-canary-1261"}`,
    ],
    ["malformed info JSON", "200 OK", "engine said opaque-info-canary-1261"],
  ] as const)("redacts runtime-registered values from %s", async (_case, status, body) => {
    // Given
    const canary = "opaque-info-canary-1261";
    Effect.runSync(fixtureRedaction.registerValues([canary]));
    const client = answering(`HTTP/1.1 ${status}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
    // When
    const failure = await Effect.runPromise(client.info.pipe(Effect.flip));
    // Then
    expect(JSON.stringify(failure)).not.toContain(canary);
    expect(JSON.stringify(failure)).toContain("[redacted]");
    expect(failure.providerId).toBe(ctx.providerId);
  });

  test("constructs a lazy named-pipe client when given a Docker Desktop URI", () => {
    // Given / When
    const client = makeDockerApiClient({ host: "npipe:////./pipe/docker_engine", transport: SOCKET }, ctx);
    // Then: info is an Effect, not a function, in the existing EngineApiClient contract.
    expect(typeof client.request).toBe("function");
    expect(typeof client.stream).toBe("function");
    expect(Effect.isEffect(client.info)).toBe(true);
    expect(normalizeNamedPipePath("npipe:////./pipe/docker_engine")).toBe("\\\\.\\pipe\\docker_engine");
  });

  test("sends the versioned request when using the named-pipe transport", async () => {
    // Given
    const paths: string[] = [];
    const writes: Array<string | Uint8Array> = [];
    const client = makeSocketTransportClient("\\\\.\\pipe\\docker_engine", async (path) => {
      paths.push(path);
      return connection(writes);
    });
    // When
    const response = await client.request({ method: "GET", path: "/info" });
    // Then
    expect(paths).toEqual(["\\\\.\\pipe\\docker_engine"]);
    expect(writes[0]).toStartWith(`GET ${DOCKER_API_PREFIX}/info HTTP/1.1\r\n`);
    expect(response).toMatchObject({ status: 200, body: "{}" });
    expect(DOCKER_API_PREFIX).toBe(`/v${DOCKER_API_PREFERRED_VERSION}`);
  });

  test.each([
    ["http://127.0.0.1:2375/v1.43", "127.0.0.1", 2375, "plain"],
    ["http://host/v1.43", "host", 80, "plain"],
    ["https://host/v1.43", "host", 443, "system-ca"],
  ] as const)("preserves the target port for %s", async (base, host, port, kind) => {
    // Given
    const targets: unknown[] = [];
    const writes: Array<string | Uint8Array> = [];
    const client = makeTcpTransportClient(base, { kind }, async (target) => {
      targets.push(target);
      return connection(writes);
    });
    // When
    await client.request({ method: "GET", path: "/info" });
    // Then
    expect(targets).toEqual([expect.objectContaining({ host, port })]);
    expect(writes[0]).toStartWith(`GET ${DOCKER_API_PREFIX}/info HTTP/1.1\r\n`);
  });

  test("the transport alone decides whether a TCP connection uses TLS", async () => {
    // Given hosts whose scheme disagrees with the transport the resolver chose.
    const seen: Array<{ readonly host: string; readonly tls: boolean }> = [];
    const connect = async (target: ConnectionOptions) => {
      seen.push({ host: String(target.host), tls: target.rejectUnauthorized === true });
      return connection([]);
    };
    // When
    await makeTcpTransportClient("https://plain.example:2376", { kind: "plain" }, connect).request({
      method: "GET",
      path: "/info",
    });
    await makeTcpTransportClient("http://verified.example:2376", { kind: "system-ca" }, connect).request({
      method: "GET",
      path: "/info",
    });
    // Then
    expect(seen).toEqual([
      { host: "plain.example", tls: false },
      { host: "verified.example", tls: true },
    ]);
  });

  test("a socket transport streams over the Unix socket its host names", async () => {
    // Given a socket that answers one HTTP request.
    const path = `${tmpdir()}/lando-docker-api-${process.pid}-${Date.now()}.sock`;
    const listener = Bun.listen({
      unix: path,
      socket: {
        data: (socket) => {
          socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
        },
      },
    });
    try {
      const client = makeDockerApiClient({ host: `unix://${path}`, transport: SOCKET }, ctx);
      if (client.stream === undefined) throw new TypeError("Expected stream API");
      // When
      const chunks = await Effect.runPromise(
        client.stream({ method: "GET", path: "/version" }).pipe(Stream.runCollect),
      );
      // Then
      expect(new TextDecoder().decode(Buffer.concat([...chunks]))).toBe("ok");
    } finally {
      listener.stop(true);
      rmSync(path, { force: true });
    }
  });

  test("sends a JSON body with its headers and returns the response headers", async () => {
    // Given
    const writes: Array<string | Uint8Array> = [];
    const request = requestOf(
      makeSocketDockerApiClient("unix:///var/run/docker.sock", ctx, undefined, async (path) => {
        expect(path).toBe("/var/run/docker.sock");
        return connection(
          writes,
          'HTTP/1.1 201 Created\r\nContent-Length: 11\r\nApi-Version: 1.51\r\n\r\n{"ok":true}',
        );
      }),
    );
    // When
    const response = await Effect.runPromise(
      request({
        method: "POST",
        path: "/containers/create",
        body: { Image: "test" },
        headers: { "X-Registry-Auth": "e30=" },
      }),
    );
    // Then
    expect(response).toEqual({
      status: 201,
      body: '{"ok":true}',
      headers: { "content-length": "11", "api-version": "1.51" },
    });
    const sent = writes.join("");
    expect(sent).toStartWith(`POST ${DOCKER_API_PREFIX}/containers/create HTTP/1.1\r\n`);
    expect(sent).toContain("\r\nContent-Type: application/json\r\n");
    expect(sent).toContain("\r\nX-Registry-Auth: e30=\r\n");
    expect(sent).toEndWith('\r\n\r\n{"Image":"test"}');
  });

  test.each(["parse", "write", "read", "http"] as const)(
    "maps %s transport errors with the supplied context",
    async (kind) => {
      // Given
      const cause = new ContainerTransportError({
        kind,
        operation: "transport",
        message: "Transport failed.",
      });
      const request = requestOf(
        makeSocketDockerApiClient("/var/run/docker.sock", ctx, undefined, async () => ({
          ...connection([]),
          [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(cause) }),
        })),
      );
      // When
      const error = await Effect.runPromise(request({ method: "GET", path: "/info" }).pipe(Effect.flip));
      // Then
      expect(error).toBeInstanceOf(kind === "parse" ? ProviderInternalError : ProviderUnavailableError);
      expect(error.providerId).toBe(ctx.providerId);
      expect(error.remediation).toBe(ctx.remediation);
      expect(error.cause).toBe(cause);
    },
  );

  test.each([
    ["before answering", ""],
    ["partway through its answer", "HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{"],
  ])("an engine that closes the connection %s is unavailable", async (_when, response) => {
    const request = requestOf(
      makeSocketDockerApiClient("/var/run/docker.sock", ctx, undefined, async () => connection([], response)),
    );
    const error = await Effect.runPromise(request({ method: "GET", path: "/info" }).pipe(Effect.flip));
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    expect(error.remediation).toBe(ctx.remediation);
  });

  describe.skipIf(process.platform === "win32")("an engine that cannot be reached", () => {
    const failureFor = async (prepare: (path: string) => Promise<void>) => {
      const root = await mkdtemp(join(tmpdir(), "lando-docker-unreachable-"));
      const path = join(root, "engine.sock");
      try {
        await prepare(path);
        const client = makeDockerApiClient(
          { host: `unix://${path}`, transport: SOCKET },
          {
            ...ctx,
            unreachableRemediation: "Start Docker Engine, then retry.",
            socketAccessRemediation: "Join the docker group, then retry.",
          },
        );
        return await Effect.runPromise(requestOf(client)({ method: "GET", path: "/info" }).pipe(Effect.flip));
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    };

    test.each([
      ["a missing socket", async () => undefined],
      ["a socket nothing listens on", (path: string) => writeFile(path, "")],
    ] as const)("names how to start the engine for %s", async (_case, prepare) => {
      const failure = await failureFor(prepare);
      expect(failure).toBeInstanceOf(ProviderUnavailableError);
      expect(failure.message).toBe("Failed to connect to the container runtime socket.");
      expect(failure.remediation).toBe("Start Docker Engine, then retry.");
    });

    test.skipIf(process.getuid?.() === 0)("says when the socket denies access", async () => {
      const failure = await failureFor(async (path) => {
        await writeFile(path, "");
        await chmod(path, 0o000);
      });
      expect(failure.message).toBe("Permission denied while connecting to the container runtime socket.");
      expect(failure.remediation).toBe("Join the docker group, then retry.");
    });
  });

  test("carries a 1 MB request body and a 4 MB chunked response", async () => {
    const value = `PAYLOAD=${"a".repeat(1024 * 1024)}`;
    const answer = "b".repeat(4 * 1024 * 1024);
    let received = "";
    await withEngine(
      (socket) =>
        onRequest(socket, (body) => {
          received = body.toString();
          socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n");
          for (let offset = 0; offset < answer.length; offset += 100_000) {
            const part = answer.slice(offset, offset + 100_000);
            socket.write(`${part.length.toString(16)}\r\n${part}\r\n`);
          }
          socket.end("0\r\n\r\n");
        }),
      async ({ request }) => {
        const response = await Effect.runPromise(
          request({ method: "POST", path: "/containers/create", body: { Env: [value] } }),
        );
        expect(response.status).toBe(200);
        expect(response.body === answer).toBe(true);
        expect(received === JSON.stringify({ Env: [value] })).toBe(true);
      },
    );
  });

  test("returns a body that contains a blank CRLF line whole", async () => {
    const body = '{"log":"\r\n\r\n"}\r\n\r\nX-Not-A-Header: 1\n204';
    const request = requestOf(answering(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n${body}`));
    const response = await Effect.runPromise(request({ method: "GET", path: "/containers/a/logs" }));
    expect(response).toEqual({ status: 200, body, headers: { "content-length": String(body.length) } });
  });

  test("returns the engine's error when it answers without reading the whole body", async () => {
    const body = '{"message":"No such container: gone"}';
    async function* archive() {
      for (let part = 0; part < 64; part += 1) yield new Uint8Array(256 * 1024);
    }
    await withEngine(
      (socket) =>
        socket.once("data", () => {
          socket.pause();
          socket.write(`HTTP/1.1 404 Not Found\r\nContent-Length: ${body.length}\r\n\r\n${body}`, () =>
            socket.destroy(),
          );
        }),
      async ({ request }) => {
        const response = await Effect.runPromise(
          request({ method: "PUT", path: "/containers/gone/archive?path=/", stdin: archive() }),
        );
        expect(response).toMatchObject({ status: 404, body });
      },
    );
  });

  test("serves many parallel requests and leaves no connection open", async () => {
    await withEngine(
      (socket) => onRequest(socket, () => socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")),
      async ({ request, open }) => {
        const responses = await Effect.runPromise(
          Effect.all(
            Array.from({ length: 200 }, (_, index) =>
              request({ method: "GET", path: `/containers/c${index}/json` }),
            ),
            { concurrency: "unbounded" },
          ),
        );
        expect(responses.every(({ status, body }) => status === 200 && body === "{}")).toBe(true);
        for (let attempt = 0; open.size > 0 && attempt < 200; attempt += 1) await Bun.sleep(5);
        expect(open.size).toBe(0);
      },
    );
  });

  test("HTTPS transport always verifies, whatever DOCKER_TLS_VERIFY says", async () => {
    const prev = process.env.DOCKER_TLS_VERIFY;
    const seen: unknown[] = [];
    const connect = async (target: ConnectionOptions) => {
      seen.push(target.rejectUnauthorized);
      return connection([]);
    };
    try {
      for (const value of ["0", "1", undefined]) {
        if (value === undefined) delete process.env.DOCKER_TLS_VERIFY;
        else process.env.DOCKER_TLS_VERIFY = value;
        await makeTcpTransportClient("https://docker.example:2376", { kind: "system-ca" }, connect).request({
          method: "GET",
          path: "/info",
        });
      }
      expect(seen).toEqual([true, true, true]);
    } finally {
      if (prev === undefined) delete process.env.DOCKER_TLS_VERIFY;
      else process.env.DOCKER_TLS_VERIFY = prev;
    }
  });
});
