import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const ROUTER_ENV = {
  LANDO_ROUTER_HTTP_PORT: "18080",
  LANDO_ROUTER_HTTPS_PORT: "18443",
} as const;

const serverScript = [
  'const http = require("http");',
  "http.createServer((_req, res) => {",
  '  res.writeHead(200, { "content-type": "text/plain" });',
  '  res.end("ok");',
  "}).listen(8080, '0.0.0.0');",
].join("\n");

export const cases: readonly GuideCase[] = [
  {
    id: "https-only-route-upgrades-http",
    reason:
      "An HTTP request to an HTTPS-only route is redirected (302 GET, 307 POST) to the same host, path, and query on the published HTTPS port (#3217)",
    tags: ["services", "router", "proxy"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 300_000,
    run: (context) =>
      Effect.gen(function* () {
        const run = Effect.fnUntraced(function* (command: string) {
          const result = yield* context.runCli(command, { env: ROUTER_ENV });
          expect(result.exitCode, result.stderr || result.stdout).toBe(0);
          return result.stdout.trim();
        });
        yield* Effect.promise(async () => {
          await Bun.write(join(context.testDir, "server.js"), serverScript);
          await Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: https-upgrade-check
primary: web
services:
  web:
    type: lando
    image: node:22-alpine
    command: ["node", "/app/server.js"]
    endpoints:
      - web=http:8080
    routes:
      - hostname: upgrade.https-upgrade-check.lndo.site
        scheme: https
        endpoint: web
`,
          );
        });
        yield* Effect.addFinalizer(() =>
          context.runCli("lando destroy --yes --volumes", { env: ROUTER_ENV }).pipe(Effect.ignore),
        );
        yield* run("lando start --format=json");

        const httpsUrl = yield* run(
          `lando info --jq '.result.services[] | select(.service == "web") | .routes[] | select(.protocol == "https") | .url'`,
        );
        const { hostname, port } = new URL(httpsUrl);
        expect(port, "the check needs a published HTTPS port other than 443").not.toBe("");
        // The app has no HTTP URL to read the port from.
        const httpPort = yield* run(
          `lando global:info --jq '.result.services[] | select(.service == "traefik") | .connections[] | select(.scope == "host" and .protocol == "http") | .port'`,
        );
        expect(httpPort).toMatch(/^\d+$/u);
        const request = async (method: "GET" | "POST") => {
          const child = Bun.spawn(
            [
              "curl",
              "--silent",
              "--show-error",
              "--noproxy",
              "*",
              "--request",
              method,
              "--resolve",
              `${hostname}:${httpPort}:127.0.0.1`,
              "--write-out",
              "%{http_code}\n%{redirect_url}",
              "--output",
              "/dev/null",
              `http://${hostname}:${httpPort}/check?a=1`,
            ],
            { stdout: "pipe", stderr: "pipe", stdin: "ignore" },
          );
          const [code, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          expect(code, stderr).toBe(0);
          const [statusText, location] = stdout.split("\n");
          return { status: Number(statusText), location };
        };

        const getResult = yield* Effect.promise(() => request("GET"));
        expect(getResult).toEqual({ status: 302, location: `${httpsUrl}/check?a=1` });

        const postResult = yield* Effect.promise(() => request("POST"));
        expect(postResult).toEqual({ status: 307, location: `${httpsUrl}/check?a=1` });
      }),
  },
];
