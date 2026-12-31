import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { Agent, createServer as createHttpServer, request } from "node:http";
import { type Socket, connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Option, Schema } from "effect";
import { type MarkerMode, type MarkerReply, makeIdentityMarker } from "./engine-identity-marker.ts";

const Info = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

const isAttach = (method: string | undefined, url: string | undefined) =>
  method === "POST" &&
  /^\/(?:v[\d.]+\/)?(?:libpod\/)?(?:exec\/[^/]+\/start|containers\/[^/]+\/attach)(?:\?|$)/u.test(url ?? "");

const socketStamp = (path: string) => {
  try {
    const socket = statSync(path, { bigint: true });
    return socket.isSocket() ? `${socket.dev}:${socket.ino}:${socket.ctimeNs}` : undefined;
  } catch (cause) {
    if (cause instanceof Error && "code" in cause) return undefined;
    throw cause;
  }
};

/** Simulate engine evidence at the wire; never create, edit or remove the real daemon's marker. */
export async function startIdentityProxy(target: string, mode: MarkerMode) {
  const targetStamp = socketStamp(target);
  const directory = await mkdtemp(join(tmpdir(), "ldr-identity-proxy-"));
  const socketPath = join(directory, "podman.sock");
  const httpPath = join(directory, "http.sock");
  const markerAgent = new Agent({ keepAlive: true, maxSockets: 1 });
  let hostname: string | undefined;
  const marker = makeIdentityMarker({
    mode,
    isCurrent: (connection) =>
      !connection.destroyed && targetStamp !== undefined && socketStamp(target) === targetStamp,
    read: (path) =>
      new Promise<MarkerReply>((resolve, reject) => {
        request(
          { socketPath: target, path, agent: markerAgent, signal: AbortSignal.timeout(30_000) },
          (res) => {
            const connection = res.socket;
            res.setEncoding("utf8");
            let body = "";
            res.on("data", (chunk: string) => {
              body += chunk;
            });
            res.once("error", reject);
            res.once("end", () =>
              resolve({ status: res.statusCode ?? 502, body, headers: res.headers, connection }),
            );
          },
        )
          .once("error", reject)
          .end();
      }),
  });
  const sockets = new Set<Socket>();
  const http = createHttpServer((client, result) => {
    const url = new URL(client.url ?? "/", "http://localhost");
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch (cause) {
      if (!(cause instanceof URIError)) throw cause;
      result.writeHead(400).end();
      return;
    }
    const path = pathname
      .replace(/^\/v[\d.]+(?=\/)/u, "")
      .replace(/^\/libpod(?=\/)/u, "")
      .replace(/\/+$/u, "");
    marker.route({ url, path, client, result }, forward);

    function forward(body?: Buffer) {
      if (!marker.canForward()) {
        result.writeHead(502).end();
        return;
      }
      const upstream = request(
        {
          socketPath: target,
          ...(client.url === undefined ? {} : { path: client.url }),
          ...(client.method === undefined ? {} : { method: client.method }),
          headers: client.headers,
          agent: false,
        },
        (response) => {
          const status = response.statusCode ?? 502;
          const reportedHost = hostname;
          if (client.method !== "GET" || path !== "/info" || reportedHost === undefined || status !== 200) {
            result.writeHead(status, response.headers);
            response.pipe(result);
            return;
          }
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const info = Schema.decodeUnknownOption(Info)(Buffer.concat(chunks).toString("utf8"));
            if (Option.isNone(info)) {
              result.writeHead(502).end();
              return;
            }
            const { host } = info.value;
            const rewritten =
              typeof host === "object" && host !== null
                ? { ...info.value, host: { ...host, hostname: reportedHost } }
                : { ...info.value, Name: reportedHost };
            result.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(rewritten));
          });
        },
      );
      upstream.once("error", () => result.destroy());
      result.once("close", () => upstream.destroy());
      if (body === undefined) client.pipe(upstream);
      else upstream.end(body);
    }
  });
  http.on("upgrade", (_request, socket) => socket.destroy());
  // Route the dedicated hijack connections before HTTP parsing: Podman sends an unframed
  // attach acknowledgement and exec upgrades carry a JSON body ahead of raw stdin.
  // Every ordinary connection stays on the HTTP handler, including keepalive requests.
  const server = createServer({ allowHalfOpen: true }, (client) => {
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
    let initial = Buffer.alloc(0);
    const route = (chunk: Buffer) => {
      initial = Buffer.concat([initial, chunk]);
      const newline = initial.indexOf("\r\n");
      if (newline === -1 && initial.length <= 8192) return;
      client.pause();
      client.off("data", route);
      const [method, url] = newline === -1 ? [] : initial.toString("latin1", 0, newline).split(" ");
      const attach = isAttach(method, url);
      if (attach && !marker.canForward()) {
        client.destroy();
        return;
      }
      const upstream = connect({ path: attach ? target : httpPath, allowHalfOpen: true });
      upstream.once("connect", () => {
        upstream.write(initial);
        client.pipe(upstream).pipe(client);
      });
      upstream.once("error", () => client.destroy());
      client.once("close", () => upstream.destroy());
    };
    client.on("data", route);
    client.on("error", () => client.destroy());
  });
  await new Promise<void>((ready, fail) => {
    http.once("error", fail);
    http.listen(httpPath, ready);
  });
  await new Promise<void>((ready, fail) => {
    server.once("error", fail);
    server.listen(socketPath, ready);
  });
  return {
    socketPath,
    get markerCreateRequests() {
      return marker.createRequests;
    },
    restoreForRetirement() {
      marker.restoreForRetirement();
      hostname = undefined;
    },
    reportHostname(value: string | undefined) {
      hostname = value;
    },
    reportStorage: marker.reportStorage,
    async [Symbol.asyncDispose]() {
      markerAgent.destroy();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((closed) => server.close(() => closed()));
      await new Promise<void>((closed) => http.close(() => closed()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}
