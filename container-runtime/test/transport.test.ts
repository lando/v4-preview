import { describe, expect, test } from "bun:test";

import { EventEmitter } from "node:events";

import {
  type ConnectableSocket,
  ContainerTransportError,
  type SocketHttpConnection,
  connectSocket,
  makeSocketHttpClient,
} from "@lando/container-runtime/transport";
import { normalizeNamedPipePath } from "@lando/sdk/engine-placement";

type Bytes = Uint8Array<ArrayBufferLike>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = (value: string): Bytes => encoder.encode(value);

async function* stdinBytes(...values: ReadonlyArray<string>): AsyncGenerator<Bytes> {
  for (const value of values) yield bytes(value);
}

class FakeConnection implements SocketHttpConnection {
  readonly writes: Array<string> = [];
  destroyed = false;
  ended = false;

  constructor(private readonly chunks: ReadonlyArray<Bytes>) {}

  write(data: string | Uint8Array): void {
    if (this.ended) return;
    this.writes.push(typeof data === "string" ? data : decoder.decode(data));
  }

  destroy(): void {
    this.destroyed = true;
  }

  end(): void {
    this.ended = true;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Bytes> {
    for (const chunk of this.chunks) yield chunk;
  }
}

class CountingDestroyConnection extends FakeConnection {
  destroyCalls = 0;

  override destroy(): void {
    this.destroyCalls += 1;
    super.destroy();
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (predicate: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await sleep(1);
  }
  throw new Error("condition timed out");
};

class WaitingConnection extends FakeConnection {
  constructor(
    chunks: ReadonlyArray<Bytes> = [],
    private readonly head = "HTTP/1.1 200 OK\r\n\r\n",
  ) {
    super(chunks);
  }

  override async *[Symbol.asyncIterator](): AsyncIterator<Bytes> {
    yield bytes(this.head);
    while (!this.destroyed) await sleep(1);
  }
}

class DelayedUpgradeConnection implements SocketHttpConnection {
  readonly writes: Array<string> = [];
  destroyed = false;
  ended = false;

  write(data: string | Uint8Array): void {
    if (this.ended) return;
    const text = typeof data === "string" ? data : decoder.decode(data);
    this.writes.push(text);
  }

  destroy(): void {
    this.destroyed = true;
  }

  end(): void {
    this.ended = true;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Bytes> {
    await waitFor(() => this.writes.length > 0);
    await sleep(5);
    yield bytes("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\ndone");
  }
}

class HeldReadConnection extends FakeConnection {
  private resume: (() => void) | undefined;

  constructor() {
    super([]);
  }

  finishRead(): void {
    this.resume?.();
  }

  override destroy(): void {
    super.destroy();
    this.resume?.();
  }

  override async *[Symbol.asyncIterator](): AsyncIterator<Bytes> {
    await waitFor(() => this.writes.length > 0);
    yield bytes("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    await new Promise<void>((resolve) => {
      this.resume = resolve;
    });
  }
}

class ResetAfterHeadersConnection extends FakeConnection {
  constructor(private readonly failure: Error) {
    super([]);
  }

  override async *[Symbol.asyncIterator](): AsyncIterator<Bytes> {
    yield bytes("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n");
    throw this.failure;
  }
}

describe("socket HTTP transport", () => {
  test("serializes requests and parses responses whose headers arrive in pieces", async () => {
    const connection = new FakeConnection([
      bytes("HTTP/1.1 200"),
      bytes(" OK\r\nContent-Length: 2\r\n\r\n{}"),
    ]);
    const client = makeSocketHttpClient({
      apiPrefix: "/v6.0.0",
      connect: async () => connection,
      hostHeader: "localhost",
    });

    const response = await client.request({ method: "POST", path: "/libpod/info", body: { ok: true } });

    expect(response).toMatchObject({ status: 200, body: "{}" });
    expect(connection.writes[0]).toStartWith("POST /v6.0.0/libpod/info HTTP/1.1\r\n");
    expect(connection.writes[0]).toContain("Host: localhost\r\n");
    expect(connection.writes[0]).toContain("Content-Type: application/json\r\n");
    expect(connection.writes[0]).toContain("Content-Length: 11\r\n");
    expect(connection.writes[0]).toEndWith('\r\n\r\n{"ok":true}');
    expect(connection.destroyed).toBe(true);
  });

  test("assembles chunked response bodies split across socket chunks", async () => {
    const connection = new FakeConnection([
      bytes("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhe"),
      bytes("llo\r\n6\r\n wor"),
      bytes("ld\r\n0\r\n\r\n"),
    ]);
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });

    const response = await client.request({ method: "GET", path: "/info" });

    expect(response).toMatchObject({ status: 200, body: "hello world" });
  });

  test("returns a Content-Length response without waiting for named-pipe EOF", async () => {
    const connection = new WaitingConnection([], "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
    const client = makeSocketHttpClient({ apiPrefix: "/v6.0.0", connect: async () => connection });
    try {
      const response = await Promise.race([
        client.request({ method: "GET", path: "/libpod/_ping" }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("request waited for EOF")), 500)),
      ]);
      expect(response).toMatchObject({ status: 200, body: "{}" });
      expect(connection.destroyed).toBe(true);
    } finally {
      connection.destroy();
    }
  });

  test("returns a complete chunked response without waiting for named-pipe EOF", async () => {
    const connection = new WaitingConnection(
      [],
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n",
    );
    const client = makeSocketHttpClient({ apiPrefix: "/v6.0.0", connect: async () => connection });
    try {
      const response = await Promise.race([
        client.request({ method: "GET", path: "/libpod/info" }),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("request waited for EOF")), 500)),
      ]);
      expect(response).toMatchObject({ status: 200, body: "{}" });
      expect(connection.destroyed).toBe(true);
    } finally {
      connection.destroy();
    }
  });

  for (const [method, status] of [
    ["DELETE", 204],
    ["GET", 304],
    ["HEAD", 200],
  ] as const) {
    test(`returns a ${method} ${status} response without waiting for named-pipe EOF`, async () => {
      const connection = new WaitingConnection([], `HTTP/1.1 ${status} OK\r\n\r\n`);
      const client = makeSocketHttpClient({ apiPrefix: "/v6.0.0", connect: async () => connection });
      try {
        const response = await Promise.race([
          client.request({ method, path: "/libpod/test" }),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("request waited for EOF")), 500),
          ),
        ]);
        expect(response).toEqual({ status, body: "" });
        expect(connection.destroyed).toBe(true);
      } finally {
        connection.destroy();
      }
    });
  }

  test("streams connection-close response bodies without content-length", async () => {
    const first = bytes("first");
    const second = bytes("second");
    const connection = new FakeConnection([bytes("HTTP/1.1 200 OK\r\n\r\n"), first, second]);
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });

    const chunks = await Array.fromAsync(client.stream({ method: "GET", path: "/events" }));

    expect(chunks).toEqual([first, second]);
  });

  test("streams stdin bytes onto hijacked socket requests", async () => {
    const connection = new FakeConnection([bytes("HTTP/1.1 200 OK\r\n\r\n"), bytes("done")]);
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });

    const chunks = await Array.fromAsync(
      client.stream({
        method: "POST",
        path: "/exec/abc/start",
        body: { Detach: false, Tty: true },
        stdin: stdinBytes("typed\n"),
      }),
    );

    expect(chunks).toEqual([bytes("done")]);
    expect(connection.writes[0]).toContain("POST /v1.43/exec/abc/start HTTP/1.1\r\n");
    expect(connection.writes[0]).toContain("Connection: Upgrade");
    expect(connection.writes[0]).toContain("Upgrade: tcp");
    expect(connection.writes[0]).not.toContain("Connection: close");
    expect(connection.writes.at(-1)).toBe("typed\n");
  });

  test("stops the stdin pump before destroying a completed hijacked stream", async () => {
    // Given
    const connection = new CountingDestroyConnection([
      bytes("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\ndone"),
    ]);
    let rejectNext: ((cause: Error) => void) | undefined;
    const stdin: AsyncIterable<Bytes> = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          new Promise<IteratorResult<Bytes>>((_, reject) => {
            rejectNext = reject;
          }),
        return: () => {
          rejectNext?.(new Error("stdin closed"));
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
    };
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });

    // When
    const chunks = await Array.fromAsync(client.stream({ method: "POST", path: "/exec/abc/start", stdin }));
    await Promise.resolve();

    // Then
    expect(chunks).toEqual([bytes("done")]);
    expect(connection.destroyCalls).toBe(1);
  });

  test("does not override an explicit Connection header when stdin is present", async () => {
    const connection = new FakeConnection([bytes("HTTP/1.1 200 OK\r\n\r\n"), bytes("done")]);
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });

    const chunks = await Array.fromAsync(
      client.stream({
        method: "POST",
        path: "/exec/abc/start",
        headers: { Connection: "keep-alive" },
        body: { Detach: false, Tty: true },
        stdin: stdinBytes("typed\n"),
      }),
    );

    expect(chunks).toEqual([bytes("done")]);
    expect(connection.writes[0]).toContain("Connection: keep-alive");
    expect(connection.writes[0]).not.toContain("Connection: Upgrade");
    expect(connection.writes[0]).not.toContain("Upgrade: tcp");
    expect(connection.writes[0]).not.toContain("Connection: close");
  });

  test("keeps Connection: close and omits Upgrade headers when stdin is absent", async () => {
    const connection = new FakeConnection([bytes("HTTP/1.1 200 OK\r\n\r\n"), bytes("done")]);
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });

    const chunks = await Array.fromAsync(client.stream({ method: "GET", path: "/events" }));

    expect(chunks).toEqual([bytes("done")]);
    expect(connection.writes[0]).toContain("Connection: close");
    expect(connection.writes[0]).not.toContain("Connection: Upgrade");
    expect(connection.writes[0]).not.toContain("Upgrade: tcp");
  });

  test("buffers delayed stdin until upgraded response headers are available", async () => {
    const connection = new DelayedUpgradeConnection();
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });
    let release: ((chunk: Bytes) => void) | undefined;
    async function* delayedStdin(): AsyncGenerator<Bytes> {
      yield await new Promise<Bytes>((resolve) => {
        release = resolve;
      });
    }

    const streamed = Array.fromAsync(
      client.stream({
        method: "POST",
        path: "/exec/abc/start",
        headers: { Connection: "Upgrade", Upgrade: "tcp" },
        body: { Detach: false, Tty: false },
        stdin: delayedStdin(),
      }),
    );
    await waitFor(() => release !== undefined);
    release?.(bytes("typed\n"));
    const chunks = await Promise.race([
      streamed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("stream timed out")), 1_000)),
    ]);

    expect(chunks).toEqual([bytes("done")]);
    expect(connection.writes.at(-1)).toBe("typed\n");
  });

  test("half-closes the writable side when finite stdin completes", async () => {
    const connection = new HeldReadConnection();
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });
    const streamed = Array.fromAsync(
      client.stream({
        method: "POST",
        path: "/exec/abc/start",
        headers: { Connection: "Upgrade", Upgrade: "tcp" },
        body: { Detach: false, Tty: false },
        stdin: stdinBytes("typed\n"),
      }),
    );

    try {
      await waitFor(() => connection.writes.at(-1) === "typed\n");
      expect(connection.ended).toBe(true);
      expect(connection.destroyed).toBe(false);
      expect(connection.writes[0]).toContain("POST /v1.43/exec/abc/start HTTP/1.1\r\n");
    } finally {
      connection.finishRead();
      await streamed;
    }
  });

  test("sends stdin bytes as the request body for non-hijacked requests", async () => {
    const connection = new FakeConnection([bytes("HTTP/1.1 200 OK\r\n\r\n{}")]);
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });

    const response = await client.request({
      method: "POST",
      path: "/images/load",
      stdin: stdinBytes("tar", "ball"),
    });

    expect(response).toMatchObject({ status: 200, body: "{}" });
    expect(connection.writes[0]).toContain("POST /v1.43/images/load HTTP/1.1\r\n");
    expect(connection.writes[0]).toContain("Content-Length: 7\r\n");
    expect(connection.writes.at(-1)).toBe("tarball");
  });

  test("destroys a held request socket when aborted", async () => {
    const connection = new WaitingConnection([]);
    const client = makeSocketHttpClient({ apiPrefix: "/v6.0.0", connect: async () => connection });
    const controller = new AbortController();
    const request = client.request({ method: "GET", path: "/libpod/info", signal: controller.signal });
    await waitFor(() => connection.writes.length > 0);
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(connection.destroyed).toBe(true);
  });

  test("destroys hijacked socket streams when aborted", async () => {
    const connection = new WaitingConnection([]);
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });
    const controller = new AbortController();

    const streamed = Array.fromAsync(
      client.stream({ method: "POST", path: "/exec/abc/start", signal: controller.signal }),
    );
    await sleep(1);
    controller.abort();
    await expect(streamed).rejects.toMatchObject({ name: "AbortError" });

    expect(connection.destroyed).toBe(true);
  });

  test("reports AbortError when an aborted socket throws a generic close error", async () => {
    class ClosingConnection extends WaitingConnection {
      override async *[Symbol.asyncIterator](): AsyncIterator<Bytes> {
        yield bytes("HTTP/1.1 200 OK\r\n\r\n");
        while (!this.destroyed) await sleep(1);
        throw new Error("socket closed");
      }
    }
    const connection = new ClosingConnection();
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });
    const controller = new AbortController();

    const streamed = Array.fromAsync(
      client.stream({ method: "POST", path: "/exec/abc/start", signal: controller.signal }),
    );
    await waitFor(() => connection.writes.length > 0);
    controller.abort();

    await expect(streamed).rejects.toMatchObject({ name: "AbortError" });
  });

  test("destroys the socket when aborted during an in-flight stdin stream", async () => {
    const connection = new WaitingConnection([]);
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });
    const controller = new AbortController();
    async function* hangingStdin(): AsyncGenerator<Bytes> {
      yield bytes("partial");
      await new Promise<void>(() => {});
    }

    const streamed = Array.fromAsync(
      client.stream({
        method: "POST",
        path: "/exec/abc/start",
        stdin: hangingStdin(),
        signal: controller.signal,
      }),
    );
    await waitFor(() => connection.writes.at(-1) === "partial");
    controller.abort();
    await expect(streamed).rejects.toMatchObject({ name: "AbortError" });

    expect(connection.destroyed).toBe(true);
  });

  for (const [framing, chunks] of [
    ["Content-Length", [bytes("Content-Length: 11\r\n\r\nhello"), bytes(" world")]],
    [
      "chunked",
      [
        bytes("Transfer-Encoding: chunked\r\n\r\n5\r\nhe"),
        bytes("llo\r\n6\r\n wor"),
        bytes("ld\r\n0\r\n\r\n"),
      ],
    ],
  ] as const) {
    test(`retains a split ${framing} HTTP error body when streaming`, async () => {
      // Given
      const connection = new CountingDestroyConnection([
        bytes("HTTP/1.1 500 Internal Server Error\r\n"),
        ...chunks,
      ]);
      const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });
      const controller = new AbortController();
      let responseHeads = 0;

      // When/Then
      await expect(
        Array.fromAsync(
          client.stream({
            method: "POST",
            path: "/images/create",
            signal: controller.signal,
            onResponseHead: () => {
              responseHeads += 1;
            },
          }),
        ),
      ).rejects.toMatchObject({
        kind: "http",
        details: { status: 500, body: "hello world" },
      });
      expect(responseHeads).toBe(0);
      expect(connection.destroyed).toBe(true);
      controller.abort();
      expect(connection.destroyCalls).toBe(1);
    });
  }

  for (const framing of ["Content-Length", "chunked"] as const) {
    test(`caps ${framing} stream error wire bytes without waiting for EOF`, async () => {
      // Given
      const body = "x".repeat(128 * 1024);
      const wire =
        framing === "chunked"
          ? `Transfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${body}`
          : `Content-Length: ${body.length}\r\n\r\n${body}`;
      const connection = new WaitingConnection([], `HTTP/1.1 500 Internal Server Error\r\n${wire}`);
      const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });
      const expectedBytes = 64 * 1024 - (framing === "chunked" ? 7 : 0);

      // When/Then
      try {
        await expect(
          Array.fromAsync(client.stream({ method: "POST", path: "/images/create" })),
        ).rejects.toMatchObject({
          kind: "http",
          details: { status: 500, body: "x".repeat(expectedBytes) },
        });
        expect(connection.destroyed).toBe(true);
      } finally {
        connection.destroy();
      }
    });

    test(`finishes a framed ${framing} error without waiting for EOF`, async () => {
      // Given
      const wire =
        framing === "chunked"
          ? "Transfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n"
          : "Content-Length: 2\r\n\r\n{}extra";
      const connection = new WaitingConnection([], `HTTP/1.1 500 Internal Server Error\r\n${wire}`);
      const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });

      // When/Then
      try {
        await expect(
          Array.fromAsync(client.stream({ method: "POST", path: "/images/create" })),
        ).rejects.toMatchObject({
          details: { status: 500, body: "{}" },
        });
        expect(connection.destroyed).toBe(true);
      } finally {
        connection.destroy();
      }
    });
  }

  test("cancels an incomplete framed error read and closes the socket", async () => {
    // Given
    const connection = new WaitingConnection(
      [],
      "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 100\r\n\r\n{",
    );
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });
    const controller = new AbortController();

    // When
    const streamed = Array.fromAsync(
      client.stream({ method: "POST", path: "/images/create", signal: controller.signal }),
    );
    await waitFor(() => connection.writes.length > 0);
    controller.abort();

    // Then
    await expect(streamed).rejects.toMatchObject({ name: "AbortError" });
    expect(connection.destroyed).toBe(true);
  });

  test.each([
    ["unframed", "", {}],
    ["request Upgrade", "Content-Length: 100\r\n", { Connection: "Upgrade", Upgrade: "tcp" }],
    ["response Upgrade", "Connection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: 100\r\n", {}],
  ] as const)("fails fast for a %s error without draining", async (_name, framing, headers) => {
    // Given
    const connection = new WaitingConnection([], `HTTP/1.1 500 Internal Server Error\r\n${framing}\r\n`);
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });

    // When/Then
    try {
      await expect(
        Array.fromAsync(client.stream({ method: "POST", path: "/images/create", headers })),
      ).rejects.toMatchObject({
        details: { method: "POST", path: "/images/create", status: 500 },
      });
      expect(connection.destroyed).toBe(true);
    } finally {
      connection.destroy();
    }
  });

  test("stops pending stdin without flushing it on a framed HTTP failure", async () => {
    // Given
    const connection = new CountingDestroyConnection([
      bytes("HTTP/1.1 500 Internal Server Error\r\nContent-Length: 2\r\n\r\n{}"),
    ]);
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });
    let returned = false;
    const stdin: AsyncIterable<Bytes> = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<Bytes>>(() => {}),
        return: async () => {
          returned = true;
          return { done: true, value: undefined };
        },
      }),
    };

    // When/Then
    await expect(
      Array.fromAsync(
        client.stream({ method: "POST", path: "/images/create", headers: { Connection: "close" }, stdin }),
      ),
    ).rejects.toMatchObject({
      kind: "http",
      details: { body: "{}" },
    });
    expect(returned).toBe(true);
    expect(connection.writes).toHaveLength(1);
    expect(connection.destroyCalls).toBe(1);
  });

  test("fails a non-2xx stream response immediately with its status, without draining the body", async () => {
    // A hijacked request declares no body end, so waiting for one would hang the caller.
    const connection = new WaitingConnection([], "HTTP/1.1 404 Not Found\r\n\r\n");
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });

    let caught: unknown;
    try {
      await Array.fromAsync(
        client.stream({
          method: "POST",
          path: "/exec/abc/start",
          headers: { Connection: "Upgrade", Upgrade: "tcp" },
        }),
      );
    } catch (cause) {
      caught = cause;
    }

    expect(caught).toBeInstanceOf(ContainerTransportError);
    const error = caught as ContainerTransportError;
    expect(error.kind).toBe("http");
    expect(error.details).toEqual({ method: "POST", path: "/exec/abc/start", status: 404 });
    expect(connection.destroyed).toBe(true);
  });

  test("types an otherwise-unclassified response read reset after HTTP headers", async () => {
    // Given: the response iterator exposes valid headers before its socket read resets.
    const reset = Object.assign(new Error("read ECONNRESET from /private/socket"), {
      code: "ECONNRESET" as const,
    });
    const connection = new ResetAfterHeadersConnection(reset);
    const client = makeSocketHttpClient({
      apiPrefix: "/v6.0.0",
      operation: "podman-api",
      connect: async () => connection,
    });

    // When: the production stream transport consumes the response iterator.
    let caught: unknown;
    try {
      await Array.fromAsync(client.stream({ method: "POST", path: "/libpod/images/pull" }));
    } catch (cause) {
      caught = cause;
    }

    // Then: only the closed read origin and allowlisted system code are retained.
    expect(caught).toBeInstanceOf(ContainerTransportError);
    if (!(caught instanceof ContainerTransportError)) throw new Error("expected transport error");
    expect(caught.kind).toBe("read");
    expect(caught.systemCode).toBe("ECONNRESET");
    expect(JSON.stringify(caught)).not.toContain("/private/socket");
  });

  test("rethrows an existing typed response error unchanged", async () => {
    // Given: the response iterator already classified its failure.
    const typed = new ContainerTransportError({
      kind: "http",
      operation: "podman-api",
      message: "typed failure",
    });
    const connection = new ResetAfterHeadersConnection(typed);
    const client = makeSocketHttpClient({ apiPrefix: "/v6.0.0", connect: async () => connection });

    // When/Then: response iteration preserves the existing error identity.
    await expect(
      Array.fromAsync(client.stream({ method: "POST", path: "/libpod/images/pull" })),
    ).rejects.toBe(typed);
  });

  test("normalizes an aborted response read to one cancellation error", async () => {
    // Given: cancellation is active when the response iterator reports its terminal error.
    const cancelled = Object.assign(new Error("cancelled response read"), { code: "ECONNRESET" as const });
    const connection = new ResetAfterHeadersConnection(cancelled);
    const controller = new AbortController();
    controller.abort();
    const client = makeSocketHttpClient({ apiPrefix: "/v6.0.0", connect: async () => connection });

    // When/Then: cancellation has a consistent AbortError even if the socket reports ECONNRESET.
    await expect(
      Array.fromAsync(
        client.stream({ method: "POST", path: "/libpod/images/pull", signal: controller.signal }),
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  test("never opens a socket when the buffered request body rejects", async () => {
    let connected = 0;
    const client = makeSocketHttpClient({
      apiPrefix: "/v1.43",
      connect: async () => {
        connected += 1;
        return new FakeConnection([bytes("HTTP/1.1 200 OK\r\n\r\n{}")]);
      },
    });
    async function* failingStdin(): AsyncGenerator<Bytes> {
      yield bytes("partial");
      throw new Error("tar stream broke");
    }

    await expect(
      client.request({ method: "POST", path: "/images/load", stdin: failingStdin() }),
    ).rejects.toThrow("tar stream broke");
    expect(connected).toBe(0);
  });

  test.each(["request", "stream"] as const)("%s fails when the chunked body is cut off", async (method) => {
    // Given: the engine sent its headers, then died before the body ended.
    const connection = new FakeConnection([
      bytes("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n"),
    ]);
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });
    const input = { method: "POST", path: "/containers/a/wait" } as const;

    await expect(
      method === "request" ? client.request(input) : Array.fromAsync(client.stream(input)),
    ).rejects.toMatchObject({ _tag: "ContainerTransportError", kind: "read" });
    expect(connection.destroyed).toBe(true);
  });

  test("ends a request whose body cannot be written although the connection stays open", async () => {
    const connection = new WaitingConnection([], "");
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });
    const body: { self?: unknown } = {};
    body.self = body;

    await expect(client.request({ method: "POST", path: "/containers/create", body })).rejects.toMatchObject({
      _tag: "ContainerTransportError",
      kind: "write",
    });
    expect(connection.writes).toEqual([]);
    expect(connection.destroyed).toBe(true);
  });

  test("returns a response that arrived before the write failed", async () => {
    class FailingWriteConnection extends WaitingConnection {
      override write(): void {
        throw new Error("write failed");
      }
    }
    const connection = new FailingWriteConnection(
      [],
      "HTTP/1.1 404 Not Found\r\nContent-Length: 2\r\n\r\n{}",
    );
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });

    const response = await client.request({ method: "PUT", path: "/containers/gone/archive" });

    expect(response).toMatchObject({ status: 404, body: "{}" });
  });

  test("throws a neutral transport error for malformed status lines", async () => {
    const connection = new FakeConnection([bytes("HTTP/1.1 OK\r\n\r\n{}")]);
    const client = makeSocketHttpClient({ apiPrefix: "/v1.43", connect: async () => connection });

    let caught: unknown;
    try {
      await client.request({ method: "GET", path: "/info" });
    } catch (cause) {
      caught = cause;
    }

    expect(caught).toBeInstanceOf(ContainerTransportError);
  });

  test("normalizes Docker and Podman Desktop named-pipe URIs", () => {
    expect(normalizeNamedPipePath("npipe://./pipe/docker_engine")).toBe("\\\\.\\pipe\\docker_engine");
    expect(normalizeNamedPipePath("npipe:////./pipe/podman-machine-default")).toBe(
      "\\\\.\\pipe\\podman-machine-default",
    );
    expect(normalizeNamedPipePath("/tmp/podman.sock")).toBe("/tmp/podman.sock");
  });
});

describe("socket connection handshake", () => {
  test("destroys the socket when aborted before connect", async () => {
    class WaitingSocket extends EventEmitter implements ConnectableSocket {
      destroyedByClient = false;

      destroy(): this {
        this.destroyedByClient = true;
        return this;
      }
    }
    const socket = new WaitingSocket();
    const controller = new AbortController();
    const connected = connectSocket(socket, controller.signal);
    controller.abort();
    await expect(connected).rejects.toMatchObject({ name: "AbortError" });
    expect(socket.destroyedByClient).toBe(true);
  });

  test("destroys the socket when the connection fails before connect", async () => {
    class FailingSocket extends EventEmitter implements ConnectableSocket {
      destroyedByClient = false;

      destroy(): this {
        this.destroyedByClient = true;
        return this;
      }
    }
    const socket = new FailingSocket();
    const failure = new Error("connect ENOENT");

    const connected = connectSocket(socket);
    socket.emit("error", failure);

    await expect(connected).rejects.toBe(failure);
    expect(socket.destroyedByClient).toBe(true);
  });
});
