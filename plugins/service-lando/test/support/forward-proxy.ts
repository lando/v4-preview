import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { Effect } from "effect";

/** The default route's address, which rootless Podman's containers share. Connecting a UDP socket sends nothing. */
const reachableHostAddress = async (): Promise<string> => {
  const socket = createSocket("udp4");
  try {
    socket.connect(9, "192.0.2.1");
    await once(socket, "connect");
    return socket.address().address;
  } finally {
    socket.close();
  }
};

/**
 * A forwarding proxy containers and image builds can use, open for the scope. It tunnels CONNECT and
 * forwards plain HTTP.
 */
export const acquireForwardProxy = Effect.acquireRelease(
  Effect.promise(async () => {
    const server = createServer((incoming, outgoing) => {
      const fail = () => outgoing.writeHead(502).end();
      if (!URL.canParse(incoming.url ?? "")) return fail();
      const url = new URL(incoming.url ?? "");
      const upstream = request(url, { method: incoming.method, headers: incoming.headers }, (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      });
      upstream.on("error", fail);
      incoming.pipe(upstream);
    });
    server.on("connect", (incoming, socket, head) => {
      const url = new URL(`http://${incoming.url}`);
      const upstream = connect(Number(url.port || 80), url.hostname, () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(socket).pipe(upstream);
      });
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "0.0.0.0", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("The forward proxy has no port.");
    return {
      server,
      /** For `network.proxy`: the address Lando and image builds use. */
      url: `http://${await reachableHostAddress()}:${address.port}`,
      /** The same proxy as Lando addresses it for a service on rootless Podman. */
      serviceUrl: `http://host.lando.internal:${address.port}`,
    };
  }),
  ({ server }) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    ),
);
