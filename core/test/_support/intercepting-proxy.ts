import { createServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
import type { CertificateAuthorityShape } from "@lando/sdk/services";
import { Effect, Redacted } from "effect";

/** The host `lando setup` contacts to check its downloads. */
const SETUP_HOST = "github.com";

/**
 * A corporate proxy that re-signs HTTPS, open for the scope. It answers every CONNECT itself, with a
 * certificate `ca` signs for `certificateHost`, so no request leaves this computer.
 */
export const acquireInterceptingProxy = (
  ca: CertificateAuthorityShape,
  { certificateHost = SETUP_HOST, hostname = "127.0.0.1" } = {},
) =>
  Effect.gen(function* () {
    const leaf = yield* ca.issueCert({ cn: certificateHost, sans: [certificateHost] });
    const tunnels: string[] = [];
    const origin = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          tls: { cert: leaf.certificate, key: Redacted.value(leaf.privateKey) },
          fetch: () => new Response(null, { status: 200 }),
        }),
      ),
      (server) => Effect.promise(() => server.stop(true)),
    );
    const proxy = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const server = createServer((_request, response) => response.writeHead(502).end());
        server.on("connect", (request, socket, head) => {
          tunnels.push(request.url ?? "");
          const upstream = connect(origin.port ?? 0, "127.0.0.1", () => {
            socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            upstream.write(head);
            upstream.pipe(socket).pipe(upstream);
          });
          upstream.on("error", () => socket.destroy());
          socket.on("error", () => upstream.destroy());
        });
        await new Promise<void>((resolve) => server.listen(0, hostname, resolve));
        return server;
      }),
      (server) =>
        Effect.sync(() => {
          server.close();
          server.closeAllConnections();
        }),
    );
    return { url: `http://${hostname}:${(proxy.address() as AddressInfo).port}`, tunnels };
  });
