import { expect, test } from "bun:test";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { dialPinnedAddresses, directHttpRequest } from "../src/direct-http.ts";

const listen = async (
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ readonly server: ReturnType<typeof createServer>; readonly port: number }> => {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected TCP listener");
  return { server, port: address.port };
};

const close = async (server: ReturnType<typeof createServer>): Promise<void> => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
};

test("streams response chunks and preserves status, headers, path, and request headers", async () => {
  const release = Promise.withResolvers<void>();
  const observed: Record<string, string | undefined> = {};
  const { server, port } = await listen((request, response) => {
    observed.method = request.method;
    observed.url = request.url;
    observed.host = request.headers.host;
    const header = request.headers["x-request"];
    observed.header = typeof header === "string" ? header : undefined;
    response.writeHead(206, { "x-test": "yes", "set-cookie": ["a=1", "b=2"] });
    response.write("first");
    void release.promise.then(() => {
      response.write("second");
      response.end();
    });
  });
  try {
    const response = await directHttpRequest(new URL(`http://127.0.0.1:${port}/artifact?q=1`), {
      method: "GET",
      headers: new Headers({ "x-request": "keep" }),
      signal: new AbortController().signal,
      ca: undefined,
    });
    expect(response.status).toBe(206);
    expect(response.headers.get("x-test")).toBe("yes");
    expect(response.headers.get("set-cookie")).toContain("a=1");
    expect(response.headers.get("set-cookie")).toContain("b=2");
    expect(observed).toEqual({
      method: "GET",
      url: "/artifact?q=1",
      host: `127.0.0.1:${port}`,
      header: "keep",
    });
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error("expected a streaming response body");
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe("first");
    release.resolve();
    const second = await reader.read();
    expect(second.done).toBe(false);
    expect(new TextDecoder().decode(second.value)).toBe("second");
    expect((await reader.read()).done).toBe(true);
    await reader.cancel();
  } finally {
    await close(server);
  }
});

test("returns a redirect status and Location without following it", async () => {
  let requests = 0;
  const { server, port } = await listen((_request, response) => {
    requests += 1;
    response.writeHead(302, { location: "/next" });
    response.end();
  });
  try {
    const response = await directHttpRequest(new URL(`http://127.0.0.1:${port}/start`), {
      method: "GET",
      headers: new Headers(),
      signal: new AbortController().signal,
      ca: undefined,
    });
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/next");
    expect(requests).toBe(1);
  } finally {
    await close(server);
  }
});

test.each([
  { encoding: "gzip", encode: gzipSync },
  { encoding: "deflate", encode: deflateSync },
  { encoding: "br", encode: brotliCompressSync },
] as const)(
  "decodes $encoding response bodies while preserving wire headers",
  async ({ encoding, encode }) => {
    const decoded = new TextEncoder().encode("decoded directly");
    const wire = encode(decoded);
    const { server, port } = await listen((_request, response) => {
      response.writeHead(200, {
        "content-encoding": encoding,
        "content-length": String(wire.length),
        "x-retained": "yes",
      });
      response.end(wire);
    });
    try {
      const response = await directHttpRequest(new URL(`http://127.0.0.1:${port}/`), {
        method: "GET",
        headers: new Headers(),
        signal: new AbortController().signal,
        ca: undefined,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-encoding")).toBe(encoding);
      expect(response.headers.get("content-length")).toBe(String(wire.length));
      expect(response.headers.get("x-retained")).toBe("yes");
      expect(await response.text()).toBe("decoded directly");
    } finally {
      await close(server);
    }
  },
);

test.each([
  { method: "HEAD", status: 200 },
  { method: "GET", status: 204 },
  { method: "GET", status: 304 },
] as const)("returns a null body for $method HTTP $status", async ({ method, status }) => {
  const { server, port } = await listen((_request, response) => {
    response.writeHead(status);
    response.end("ignored");
  });
  try {
    const response = await directHttpRequest(new URL(`http://127.0.0.1:${port}/`), {
      method,
      headers: new Headers(),
      signal: new AbortController().signal,
      ca: undefined,
    });
    expect(response.status).toBe(status);
    expect(response.body).toBeNull();
  } finally {
    await close(server);
  }
});

test("streams a request body to the server", async () => {
  let received = "";
  const { server, port } = await listen((request, response) => {
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      received += chunk;
    });
    request.on("end", () => {
      response.end(`echo:${received}`);
    });
  });
  try {
    const response = await directHttpRequest(new URL(`http://127.0.0.1:${port}/upload`), {
      method: "POST",
      headers: new Headers({ "content-type": "text/plain" }),
      signal: new AbortController().signal,
      ca: undefined,
      body: "payload-data",
    });
    expect(received).toBe("payload-data");
    expect(await response.text()).toBe("echo:payload-data");
  } finally {
    await close(server);
  }
});

test("dials connectionAddress while preserving the URL Host and path", async () => {
  const { server, port } = await listen((request, response) => {
    response.end(`${request.headers.host} ${request.url}`);
  });
  try {
    const response = await directHttpRequest(new URL(`http://pinned.invalid:${port}/path?q=1`), {
      method: "GET",
      headers: new Headers(),
      signal: new AbortController().signal,
      ca: undefined,
      connectionAddress: "127.0.0.1",
    });
    expect(await response.text()).toBe(`pinned.invalid:${port} /path?q=1`);
  } finally {
    await close(server);
  }
});

test("rejects with the abort reason when the signal is already aborted", async () => {
  const { server, port } = await listen((_request, response) => {
    response.end("should not be reached");
  });
  try {
    const controller = new AbortController();
    controller.abort(new Error("cancelled before start"));
    await expect(
      directHttpRequest(new URL(`http://127.0.0.1:${port}/`), {
        method: "GET",
        headers: new Headers(),
        signal: controller.signal,
        ca: undefined,
      }),
    ).rejects.toThrow(/abort/iu);
  } finally {
    await close(server);
  }
});

test("aborting mid-stream errors the response body", async () => {
  const { server, port } = await listen((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.write("first");
  });
  try {
    const controller = new AbortController();
    const response = await directHttpRequest(new URL(`http://127.0.0.1:${port}/`), {
      method: "GET",
      headers: new Headers(),
      signal: controller.signal,
      ca: undefined,
    });
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error("expected a streaming response body");
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("first");
    controller.abort(new Error("cancelled mid-stream"));
    await expect(reader.read()).rejects.toThrow();
  } finally {
    await close(server);
  }
});

test("preserves effective response.url and nonstandard wire statuses such as HTTP 618", async () => {
  const server = createTcpServer((socket) => {
    socket.once("data", () => {
      socket.end("HTTP/1.1 618 Rate Limited\r\nContent-Length: 4\r\nConnection: close\r\n\r\nwait");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected TCP address");
  try {
    const targetUrl = new URL(`http://pinned.invalid:${address.port}/artifact.tgz`);
    const response = await directHttpRequest(targetUrl, {
      method: "GET",
      headers: new Headers(),
      signal: new AbortController().signal,
      ca: undefined,
      connectionAddress: "127.0.0.1",
    });
    expect(response.status).toBe(618);
    expect(response.url).toBe(targetUrl.href);
    expect(await response.text()).toBe("wait");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("dialPinnedAddresses does not replay a request after the first peer connected", async () => {
  const attempts: string[] = [];
  await expect(
    dialPinnedAddresses(
      async (_url, init) => {
        attempts.push(init.connectionAddress ?? "none");
        init.onConnect?.(init.connectionAddress);
        throw new Error("connection reset after request sent");
      },
      new URL("http://mirror.test/upload"),
      {
        method: "POST",
        headers: new Headers(),
        signal: new AbortController().signal,
        ca: undefined,
        body: "mutation",
        addresses: ["198.51.100.1", "198.51.100.2"],
      },
    ),
  ).rejects.toThrow("connection reset after request sent");
  expect(attempts).toEqual(["198.51.100.1"]);
});

test("dialPinnedAddresses keeps a streamed request body intact across a pre-connect refusal", async () => {
  let received = "";
  const { server, port } = await listen((request, response) => {
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      received += chunk;
    });
    request.on("end", () => {
      response.end(`stream:${received}`);
    });
  });
  // Reserve an ephemeral closed port so the first candidate gets ECONNREFUSED pre-connect.
  const closedServer = createTcpServer();
  await new Promise<void>((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
  const closedAddress = closedServer.address();
  if (closedAddress === null || typeof closedAddress === "string") throw new Error("expected TCP address");
  const closedPort = closedAddress.port;
  await new Promise<void>((resolve) => closedServer.close(() => resolve()));
  try {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("streamed-payload"));
        controller.close();
      },
    });
    const dialed = await dialPinnedAddresses(
      (target, init) =>
        directHttpRequest(
          new URL(
            `http://${target.hostname}:${init.connectionAddress === "127.0.0.2" ? closedPort : port}/upload`,
          ),
          init,
        ),
      new URL(`http://mirror.invalid:${port}/upload`),
      {
        method: "POST",
        headers: new Headers({ "content-type": "text/plain" }),
        signal: new AbortController().signal,
        ca: undefined,
        body,
        addresses: ["127.0.0.2", "127.0.0.1"],
      },
    );
    expect(dialed.connectedAddress).toBe("127.0.0.1");
    expect(received).toBe("streamed-payload");
    expect(await dialed.response.text()).toBe("stream:streamed-payload");
  } finally {
    await close(server);
  }
});
