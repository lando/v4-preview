import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { type Server, type Socket, type TcpNetConnectOpts, createConnection, createServer } from "node:net";

export const loopback = "127.0.0.1";
export const httpBody = "lando loopback forwarder";
export const httpRequest = "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
export const echoEof = "echo backend received EOF\n";
const ioTimeout = 4_000;

async function listen(server: Server, port = 0) {
  const sockets = new Set<Socket>();
  let connections = 0;
  server.on("connection", (socket) => {
    connections++;
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const listening = once(server, "listening", { signal: AbortSignal.timeout(ioTimeout) });
  server.listen(port, loopback);
  try {
    await listening;
    const address = server.address();
    if (address === null || typeof address === "string") throw new TypeError("Expected a TCP backend");
    return {
      port: address.port,
      get connections() {
        return connections;
      },
      async [Symbol.asyncDispose]() {
        for (const socket of sockets) socket.destroy();
        await server[Symbol.asyncDispose]();
      },
    };
  } catch (cause) {
    await server[Symbol.asyncDispose]();
    throw cause;
  }
}

export function startHttpBackend(port: number) {
  return listen(
    createHttpServer((_request, response) => {
      response.writeHead(200, {
        Connection: "close",
        "Content-Length": Buffer.byteLength(httpBody),
        "X-Lando-Router": "no-route",
      });
      response.end(httpBody);
    }),
    port,
  );
}

export function startEchoBackend(port: number) {
  return listen(
    createServer({ allowHalfOpen: true }, (socket) => {
      socket.on("error", () => socket.destroy());
      socket.pipe(socket, { end: false });
      socket.once("end", () => socket.end(echoEof));
    }),
    port,
  );
}

type Exchange = { readonly kind: "eof" | "refused" | "reset"; readonly body: string };

export async function exchange(
  address: TcpNetConnectOpts,
  input: { readonly bytes: string; readonly halfClose?: true } = { bytes: "" },
): Promise<Exchange> {
  const response = Promise.withResolvers<Exchange>();
  const socket = createConnection({
    ...address,
    allowHalfOpen: true,
    signal: AbortSignal.timeout(ioTimeout),
  });
  let connected = false;
  let body = "";
  socket.setEncoding("utf8");
  socket.once("connect", () => {
    connected = true;
    if (input.halfClose) socket.end(input.bytes);
    else if (input.bytes !== "") socket.write(input.bytes);
  });
  socket.on("data", (chunk: string) => {
    body += chunk;
  });
  socket.once("end", () => response.resolve({ kind: "eof", body }));
  socket.once("error", (error) => {
    if ("code" in error && error.code === "ECONNREFUSED" && !connected) {
      response.resolve({ kind: "refused", body });
    } else if ("code" in error && (error.code === "ECONNRESET" || error.code === "EPIPE") && connected) {
      response.resolve({ kind: "reset", body });
    } else {
      response.reject(error);
    }
  });
  socket.once("close", () => response.reject(new TypeError("TCP socket closed without observing EOF")));
  try {
    return await response.promise;
  } finally {
    socket.destroy();
  }
}

export async function withOpenEcho(
  port: number,
  exercise: (ping: (byte: string) => Promise<string>) => Promise<void>,
) {
  const socket = createConnection({ host: loopback, port });
  socket.on("error", () => socket.destroy());
  try {
    await once(socket, "connect", { signal: AbortSignal.timeout(ioTimeout) });
    await exercise(async (byte) => {
      if (socket.destroyed) throw new TypeError("The long-lived TCP connection closed");
      const received = once(socket, "data", { signal: AbortSignal.timeout(ioTimeout) });
      socket.write(byte);
      const [chunk]: readonly unknown[] = await received;
      if (!Buffer.isBuffer(chunk)) throw new TypeError("Expected TCP data");
      return chunk.toString();
    });
  } finally {
    socket.destroy();
  }
}
