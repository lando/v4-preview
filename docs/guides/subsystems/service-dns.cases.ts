import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const ProbeResults = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      url: Schema.String,
      expected: Schema.String,
      status: Schema.Number,
      body: Schema.Struct({ app: Schema.String }),
    }),
  ),
);

const ROUTER_ENV = {
  LANDO_ROUTER_HTTP_PORT: "18080",
  LANDO_ROUTER_HTTPS_PORT: "18443",
} as const;

const appServerScript = (name: string) =>
  [
    'const http = require("http");',
    "http.createServer((_req, res) => {",
    '  res.writeHead(200, { "content-type": "application/json" });',
    `  res.end(JSON.stringify({ app: ${JSON.stringify(name)} }));`,
    "}).listen(8080, '0.0.0.0');",
  ].join("\n");

const appLandofile = (name: string) => `name: ${name}
primary: web
services:
  web:
    type: lando
    image: node:22-alpine
    command: ["node", "/app/server.js"]
    endpoints:
      - web=http:8080
    routes:
      - hostname: ${name}.lndo.site
        scheme: both
        endpoint: web
`;

const routeUrlCommand = (protocol: "http" | "https") =>
  `lando info --jq '.result.services[] | select(.service == "web") | .routes[] | select(.protocol == "${protocol}") | .url'`;

export const cases: readonly GuideCase[] = [
  {
    id: "published-urls-from-services",
    reason:
      "The exact URLs lando info prints on nonstandard router ports work from the app's own service and across apps, alongside port-less URLs (#4010)",
    tags: ["subsystems", "networking", "dns", "proxy"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 300_000,
    run: (context) =>
      Effect.gen(function* () {
        const dirA = join(context.testDir, "ownurl-a");
        const dirB = join(context.testDir, "ownurl-b");
        const suffix = crypto.randomUUID().slice(0, 8);
        const appA = `ownurl-a-${suffix}`;
        const appB = `ownurl-b-${suffix}`;
        yield* Effect.promise(async () => {
          await mkdir(dirA, { recursive: true });
          await mkdir(dirB, { recursive: true });
          await Bun.write(join(dirA, "server.js"), appServerScript(appA));
          await Bun.write(join(dirA, ".lando.yml"), appLandofile(appA));
          await Bun.write(join(dirB, "server.js"), appServerScript(appB));
          await Bun.write(join(dirB, ".lando.yml"), appLandofile(appB));
        });

        const run = Effect.fnUntraced(function* (command: string, enter?: string) {
          const result = yield* context.runCli(command, {
            env: ROUTER_ENV,
            ...(enter === undefined ? {} : { enter }),
          });
          expect(result.exitCode, result.stderr || result.stdout).toBe(0);
          return result.stdout.trim();
        });

        const destroy = (appDir: string) =>
          Effect.addFinalizer(() =>
            Effect.gen(function* () {
              // Once cleanup is registered, the cwd is always one of the two sibling apps.
              yield* run("lando --version", `../${appDir}`);
              yield* run("lando destroy --yes --volumes");
            }).pipe(Effect.orDie),
          );

        yield* run("lando --version", "ownurl-a");
        yield* destroy("ownurl-a");
        yield* run("lando start --format=json");
        const aHttp = yield* run(routeUrlCommand("http"));
        const aHttps = yield* run(routeUrlCommand("https"));

        yield* run("lando --version", "../ownurl-b");
        yield* destroy("ownurl-b");
        yield* run("lando start --format=json");
        const bHttp = yield* run(routeUrlCommand("http"));
        const bHttps = yield* run(routeUrlCommand("https"));

        for (const url of [aHttp, aHttps, bHttp, bHttps]) {
          expect(new URL(url).port, `${url} must carry a nonstandard port`).not.toBe("");
        }

        yield* run("lando --version", "../ownurl-a");
        const probeUrls = [
          { url: aHttp, app: appA },
          { url: aHttps, app: appA },
          { url: `http://${appA}.lndo.site/`, app: appA },
          { url: `https://${appA}.lndo.site/`, app: appA },
          { url: bHttp, app: appB },
          { url: bHttps, app: appB },
          { url: `http://${appB}.lndo.site/`, app: appB },
          { url: `https://${appB}.lndo.site/`, app: appB },
        ];
        const probeScript = [
          'const http = require("http");',
          'const https = require("https");',
          `const targets = ${JSON.stringify(probeUrls)};`,
          "const get = (u) => new Promise((resolve, reject) => {",
          '  const mod = u.startsWith("https:") ? https : http;',
          "  const req = mod.get(u, { rejectUnauthorized: false }, (res) => {",
          '    let body = "";',
          '    res.on("data", (c) => (body += c));',
          '    res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(body) }));',
          "  });",
          '  req.on("error", reject);',
          "});",
          "(async () => {",
          "  const results = [];",
          "  for (const t of targets) results.push({ url: t.url, expected: t.app, ...(await get(t.url)) });",
          "  console.log(JSON.stringify(results));",
          "})();",
        ].join("\n");

        yield* Effect.promise(() => Bun.write(join(dirA, "probe.js"), probeScript));
        const out = yield* run("lando exec web -- node /app/probe.js");
        const results = Schema.decodeUnknownSync(ProbeResults)(out);
        expect(results).toHaveLength(probeUrls.length);
        for (const item of results) {
          expect(item.status, item.url).toBe(200);
          expect(item.body.app, item.url).toBe(item.expected);
        }
      }),
  },
  {
    id: "router-rejoins-app-networks-after-setup",
    reason:
      "When lando setup replaces the router container, it rejoins running apps' networks before returning so public hostnames keep resolving from services (#4029)",
    tags: ["subsystems", "networking", "dns", "proxy"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 300_000,
    run: (context) =>
      Effect.gen(function* () {
        const suffix = crypto.randomUUID().slice(0, 8);
        const appName = `rejoin-${suffix}`;
        const appDir = join(context.testDir, "rejoin-app");
        yield* Effect.promise(async () => {
          await mkdir(appDir, { recursive: true });
          await Bun.write(join(appDir, "server.js"), appServerScript(appName));
          await Bun.write(
            join(appDir, ".lando.yml"),
            `${appLandofile(appName)}  worker:\n    type: lando\n    image: node:22-alpine\n    command: ["sleep", "infinity"]\n`,
          );
        });

        const runWithEnv = Effect.fnUntraced(function* (
          command: string,
          env: Readonly<Record<string, string>>,
          enter?: string,
        ) {
          const result = yield* context.runCli(command, {
            env,
            ...(enter === undefined ? {} : { enter }),
          });
          expect(result.exitCode, result.stderr || result.stdout).toBe(0);
          return result.stdout.trim();
        });

        const firstEnv = { LANDO_ROUTER_HTTP_PORT: "18180", LANDO_ROUTER_HTTPS_PORT: "18543" } as const;
        const nextEnv = { LANDO_ROUTER_HTTP_PORT: "18181", LANDO_ROUTER_HTTPS_PORT: "18544" } as const;

        yield* runWithEnv("lando --version", firstEnv, "rejoin-app");
        yield* Effect.addFinalizer(() =>
          runWithEnv("lando destroy --yes --volumes", nextEnv).pipe(Effect.asVoid, Effect.orDie),
        );

        yield* runWithEnv("lando start --format=json", firstEnv);
        const beforeUrl = yield* runWithEnv(routeUrlCommand("http"), firstEnv);
        const fetchFromWorker = (url: string, env: Readonly<Record<string, string>>) =>
          runWithEnv(
            `lando exec worker -- node -e 'fetch(${JSON.stringify(url)}).then(async r => console.log(JSON.stringify({ status: r.status, body: await r.json() })))'`,
            env,
          ).pipe(Effect.map((out) => JSON.parse(out)));
        expect(yield* fetchFromWorker(beforeUrl, firstEnv)).toEqual({ status: 200, body: { app: appName } });

        yield* runWithEnv(
          "lando setup --skip-shell-integration --skip-file-sync --skip-install-ca --yes --no-interactive",
          nextEnv,
        );

        const afterUrl = yield* runWithEnv(routeUrlCommand("http"), nextEnv);
        expect(afterUrl, "setup must have moved the router").not.toBe(beforeUrl);
        // Without the router on this network the name falls through to public DNS, which answers 127.0.0.1.
        const resolved = yield* runWithEnv(`lando exec worker -- getent hosts ${appName}.lndo.site`, nextEnv);
        expect(resolved).not.toMatch(/^127\.0\.0\.1\b/);
        expect(yield* fetchFromWorker(afterUrl, nextEnv)).toEqual({ status: 200, body: { app: appName } });
      }),
  },
];
