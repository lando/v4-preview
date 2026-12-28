import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const echoScript = [
  'const http = require("http");',
  "http.createServer((req, res) => {",
  '  res.writeHead(200, { "content-type": "application/json" });',
  "  res.end(JSON.stringify({ header: req.headers['x-template-literal'] ?? null }));",
  "}).listen(8080, '0.0.0.0');",
].join("\n");

export const cases: readonly GuideCase[] = [
  {
    id: "service-routes-are-the-only-home",
    reason: "A local !override replaces every shared route, and the old top-level map is refused",
    tags: ["proxy", "routes", "layers"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const write = (file: string, text: string) =>
          Effect.promise(() => Bun.write(join(context.testDir, file), text));
        const shared = "name: route-home\nservices:\n  web:\n    type: nginx\n";
        yield* write(".lando.yml", `${shared}    routes:\n      - app.lndo.site\n      - api.lndo.site\n`);
        yield* write(
          ".lando.local.yml",
          "services:\n  web:\n    routes: !override\n      - mine.lndo.site\n",
        );
        const configured = yield* context.runCli("lando app:config get services.web.routes --format=json");
        expect(configured.exitCode, configured.stdout).toBe(0);
        expect(JSON.parse(configured.stdout).result.value).toEqual(["mine.lndo.site"]);

        const refusal = Effect.fnUntraced(function* (text: string) {
          yield* write(".lando.yml", `${text}proxy:\n  web:\n    - app.lndo.site\n`);
          const refused = yield* context.runCli("lando app:config:lint --format=json");
          expect(refused.exitCode, refused.stdout).toBe(1);
          return JSON.parse(refused.stdout).result.violations;
        });
        // Only Lando 3 reads this file as it is. With `lando: "^4"`, the map is a mistake in a Lando 4 file.
        expect(yield* refusal(shared)).toEqual([
          expect.objectContaining({
            suggestion: expect.stringContaining("app:config:translate --from lando3"),
          }),
        ]);
        expect(yield* refusal(`lando: "^4"\n${shared}`)).toEqual([
          expect.objectContaining({
            path: ["proxy"],
            suggestion: expect.stringContaining("services.<name>.routes"),
          }),
        ]);
      }),
  },
  {
    id: "route-filter-literal-braces",
    reason:
      "A route filter value written with literal Go-template braces reaches the backend unchanged without breaking Traefik's file provider",
    tags: ["proxy", "routes", "filters"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 300_000,
    run: (context) =>
      Effect.gen(function* () {
        const run = Effect.fnUntraced(function* (command: string) {
          const result = yield* context.runCli(command);
          expect(result.exitCode, result.stderr || result.stdout).toBe(0);
          return result.stdout.trim();
        });
        yield* Effect.promise(async () => {
          await Bun.write(join(context.testDir, "server.js"), echoScript);
          await Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: route-literal-braces
primary: web
services:
  web:
    type: lando
    image: node:22-alpine
    command: ["node", "/app/server.js"]
    endpoints:
      - web=http:8080
    routes:
      - hostname: lit.route-literal-braces.lndo.site
        scheme: http
        endpoint: web
        filters:
          - kind: requestHeader
            header: X-Template-Literal
            value: "Hello {{{{ name }}"
`,
          );
        });
        yield* Effect.addFinalizer(() => run("lando destroy --yes --volumes").pipe(Effect.orDie));
        yield* run("lando start --format=json");

        const url = yield* run(
          `lando info --jq '.result.services[] | select(.service == "web") | .routes[] | select(.protocol == "http") | .url'`,
        );
        expect(url).toMatch(/^http:\/\/lit\.route-literal-braces\.lndo\.site(?::\d+)?$/u);

        const parsed = new URL(url);
        const port = parsed.port || "80";
        const body = yield* Effect.promise(async () => {
          const child = Bun.spawn(
            [
              "curl",
              "--silent",
              "--show-error",
              "--noproxy",
              "*",
              "--resolve",
              `${parsed.hostname}:${port}:127.0.0.1`,
              `${url}/`,
            ],
            { stdout: "pipe", stderr: "pipe", stdin: "ignore" },
          );
          const [code, stdout, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          expect(code, stderr).toBe(0);
          return stdout;
        });
        expect(JSON.parse(body)).toEqual({ header: "Hello {{ name }}" });
      }),
  },
];
