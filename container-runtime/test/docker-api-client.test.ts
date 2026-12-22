import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { ConnectionOptions } from "node:tls";
import { makeRedactionService } from "@lando/redaction/service";
import { normalizeNamedPipePath } from "@lando/sdk/engine-placement";
import { ProviderInternalError, ProviderUnavailableError } from "@lando/sdk/errors";
import { Effect, Stream } from "effect";
import {
  DOCKER_API_PREFIX,
  makeDockerApiClient,
  makeNamedPipeTransportClient,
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

const connection = (writes: Array<string | Uint8Array>): SocketHttpConnection => ({
  async *[Symbol.asyncIterator]() {
    yield new TextEncoder().encode("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
  },
  write: (data) => {
    writes.push(data);
  },
  end: () => {},
  destroy: () => {},
});

describe("Docker API client", () => {
  test("redacts runtime-registered values in malformed curl stdout", async () => {
    // Given
    const canary = "opaque-curl-canary-1261";
    Effect.runSync(fixtureRedaction.registerValues([canary]));
    const spawn = new Proxy(Bun.spawn, {
      apply: () => ({
        stdout: new Blob([`engine said ${canary}`]).stream(),
        stderr: new Blob([]).stream(),
        stdin: null,
        exited: Promise.resolve(0),
      }),
    });
    const request = makeDockerApiClient({ host: "unix:///var/run/docker.sock", transport: SOCKET }, ctx, {
      spawn,
    }).request;
    if (request === undefined) throw new TypeError("Expected request client");
    // When
    const failure = await Effect.runPromise(request({ method: "GET", path: "/info" }).pipe(Effect.flip));
    // Then
    expect(failure.details).toBe("engine said [redacted]");
    expect(failure.message).not.toContain(canary);
    expect(failure.operation).toBe("docker-api");
    expect(failure.providerId).toBe(ctx.providerId);
  });

  test.each([
    ["a failed info request", `{"message":"engine said opaque-info-canary-1261"}\n500`, 0, "info"],
    ["malformed info JSON", "engine said opaque-info-canary-1261\n200", 0, "info"],
    ["a failed curl request", "", 7, "request"],
  ] as const)("redacts runtime-registered values from %s", async (_case, stdout, exitCode, call) => {
    // Given
    const canary = "opaque-info-canary-1261";
    Effect.runSync(fixtureRedaction.registerValues([canary]));
    const spawn = new Proxy(Bun.spawn, {
      apply: () => ({
        stdout: new Blob([stdout]).stream(),
        stderr: new Blob([`curl said ${canary}`]).stream(),
        stdin: null,
        exited: Promise.resolve(exitCode),
      }),
    });
    const client = makeDockerApiClient({ host: "unix:///var/run/docker.sock", transport: SOCKET }, ctx, {
      spawn,
    });
    const request = client.request;
    if (request === undefined) throw new TypeError("Expected request client");
    // When
    const failure = await Effect.runPromise(
      (call === "info" ? client.info : request({ method: "GET", path: "/info" })).pipe(Effect.flip),
    );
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
    const client = makeNamedPipeTransportClient("\\\\.\\pipe\\docker_engine", async (path) => {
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

  test("parses the curl trailer when a Unix request uses injected spawn", async () => {
    // Given: only the subprocess fields consumed by this adapter are faked.
    const calls: unknown[][] = [];
    const spawn = new Proxy(Bun.spawn, {
      apply: (_target, _receiver, args: unknown[]) => {
        calls.push(args);
        return {
          stdout: new Blob(['{"ok":true}\n201']).stream(),
          stderr: new Blob([]).stream(),
          stdin: null,
          exited: Promise.resolve(0),
        };
      },
    });
    const request = makeDockerApiClient({ host: "unix:///var/run/docker.sock", transport: SOCKET }, ctx, {
      spawn,
    }).request;
    if (request === undefined) throw new Error("Expected request client");
    // When
    const response = await Effect.runPromise(
      request({ method: "POST", path: "/containers/create", body: { Image: "test" } }),
    );
    // Then
    expect(response).toEqual({ status: 201, body: '{"ok":true}' });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toEqual([
      "curl",
      "--silent",
      "--show-error",
      "--include",
      "--unix-socket",
      "/var/run/docker.sock",
      "--request",
      "POST",
      "--write-out",
      "\n%{http_code}",
      "--header",
      "Content-Type: application/json",
      "--data",
      '{"Image":"test"}',
      `http://localhost${DOCKER_API_PREFIX}/containers/create`,
    ]);
    const spawnOptions = calls[0]?.[1];
    expect(spawnOptions).toMatchObject({ stderr: "pipe", stdin: "ignore", stdout: "pipe" });
    if (typeof spawnOptions !== "object" || spawnOptions === null || !("signal" in spawnOptions)) {
      throw new TypeError("Expected curl spawn options");
    }
    expect(spawnOptions.signal).toBeInstanceOf(AbortSignal);
  });

  test.each(["parse", "connect", "write", "read", "http"] as const)(
    "maps %s transport errors with the supplied context",
    async (kind) => {
      // Given
      const cause = new ContainerTransportError({
        kind,
        operation: "transport",
        message: "Transport failed.",
      });
      const spawn = new Proxy(Bun.spawn, {
        apply: () => {
          throw cause;
        },
      });
      const request = makeDockerApiClient({ host: "/var/run/docker.sock", transport: SOCKET }, ctx, {
        spawn,
      }).request;
      if (request === undefined) throw new Error("Expected request client");
      // When
      const error = await Effect.runPromise(request({ method: "GET", path: "/info" }).pipe(Effect.flip));
      // Then
      expect(error).toBeInstanceOf(kind === "parse" ? ProviderInternalError : ProviderUnavailableError);
      expect(error.providerId).toBe(ctx.providerId);
      expect(error.remediation).toBe(ctx.remediation);
      expect(error.cause).toBe(cause);
    },
  );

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
