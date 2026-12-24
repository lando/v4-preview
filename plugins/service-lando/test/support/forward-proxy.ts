import { createServer, request } from "node:http";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import { Effect } from "effect";

/** This machine's first address beyond loopback, normally the default route's, which Podman containers share. */
const reachableHostAddress = (): string => {
  const address = Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .find((entry) => entry.family === "IPv4" && !entry.internal)?.address;
  if (address === undefined) throw new Error("The forward proxy needs a non-loopback IPv4 address.");
  return address;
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
      url: `http://${reachableHostAddress()}:${address.port}`,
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
