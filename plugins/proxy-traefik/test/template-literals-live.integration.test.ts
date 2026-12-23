import { expect, test } from "bun:test";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { type RoutePlan, ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";

import { liveTraefikFixture, liveTraefikLayers } from "./live-traefik-fixture.ts";
import { routeOwner } from "./route-owner-fixture.ts";

const socket = resolveLiveProviderSocket();
const e2e = process.env.LANDO_GUIDE_E2E === "1";

const httpRequest = async (input: { readonly hostname: string; readonly port: number }) => {
  const child = Bun.spawn(
    [
      "curl",
      "--silent",
      "--show-error",
      "--noproxy",
      "*",
      "--connect-timeout",
      "5",
      "--max-time",
      "10",
      "--resolve",
      `${input.hostname}:${input.port}:127.0.0.1`,
      "--write-out",
      "\n%{http_code}",
      `http://${input.hostname}:${input.port}/`,
    ],
    { stdout: "pipe", stderr: "pipe", stdin: "ignore" },
  );
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(code, stderr).toBe(0);
  const statusAt = stdout.lastIndexOf("\n");
  return { status: Number(stdout.slice(statusAt + 1)), body: stdout.slice(0, statusAt) };
};

test.skipIf(socket === undefined && !e2e)(
  "delivers template-like filter values literally through real Traefik without breaking later route applies",
  async () => {
    if (socket === undefined) throw new TypeError("LANDO_GUIDE_E2E=1 requires an answering Podman socket");
    const server = Bun.serve({
      hostname: "0.0.0.0",
      port: 0,
      fetch: (request) =>
        Response.json({
          expr: request.headers.get("x-expr"),
          tpl: request.headers.get("x-tpl"),
          env: request.headers.get("x-env"),
          host: request.headers.get("host"),
        }),
    });
    try {
      const backendPort = server.port;
      if (backendPort === undefined) throw new TypeError("Backend server did not bind a port");
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fixture = yield* liveTraefikFixture(socket.socketPath);
            const service = fixture.makeService();
            if (service.prepare === undefined) throw new TypeError("Traefik preparation is required");
            yield* service.prepare(fixture.config);

            const httpPort = fixture.config.router.httpPort;
            const firstOwner = routeOwner("template-literals-first");
            const hostileRoute: RoutePlan = {
              hostname: "lit.test.lndo.site",
              scheme: "http",
              priority: 65_540,
              service: ServiceName.make("web"),
              filters: [
                { kind: "requestHeader", header: "X-Expr", value: "${{ github.sha }}" },
                { kind: "requestHeader", header: "X-Tpl", value: "Hello {{ name }}" },
                { kind: "requestHeader", header: "X-Env", value: "{{ env `HOSTNAME` }}" },
              ],
              backend: {
                service: ServiceName.make("web"),
                protocol: "http",
                port: backendPort,
                host: "host.containers.internal",
              },
            };
            yield* service.applyRoutes([hostileRoute], firstOwner);

            const first = yield* Effect.promise(() =>
              httpRequest({ hostname: "lit.test.lndo.site", port: httpPort }),
            );
            expect(first.status).toBe(200);
            expect(JSON.parse(first.body)).toEqual({
              expr: "${{ github.sha }}",
              tpl: "Hello {{ name }}",
              env: "{{ env `HOSTNAME` }}",
              host: `lit.test.lndo.site:${httpPort}`,
            });

            // A second owner's route change must still apply after the first file loaded.
            const secondOwner = routeOwner("template-literals-second");
            const secondRoute: RoutePlan = {
              hostname: "peer.test.lndo.site",
              scheme: "http",
              priority: 65_540,
              service: ServiceName.make("web"),
              backend: {
                service: ServiceName.make("web"),
                protocol: "http",
                port: backendPort,
                host: "host.containers.internal",
              },
            };
            yield* service.applyRoutes([secondRoute], secondOwner);

            const second = yield* Effect.promise(() =>
              httpRequest({ hostname: "peer.test.lndo.site", port: httpPort }),
            );
            expect(second.status).toBe(200);
            expect(JSON.parse(second.body)).toMatchObject({ host: `peer.test.lndo.site:${httpPort}` });
          }),
        ).pipe(Effect.provide(liveTraefikLayers)),
      );
    } finally {
      server.stop(true);
    }
  },
  60_000,
);
