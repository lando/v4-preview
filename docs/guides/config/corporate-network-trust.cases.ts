import { expect } from "bun:test";
import { mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { makeMintingCertificateAuthority, testCaPem } from "@lando/sdk/test";
import { Effect, Schema } from "effect";
import { acquireInterceptingProxy } from "../../../core/test/_support/intercepting-proxy.ts";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const defaults = (ca: boolean, proxy: boolean) =>
  `serviceDefaults:\n  tls:\n    ca:\n      inherit: ${ca}\n  outboundProxy:\n    inherit: ${proxy}\n`;

type ServiceInfo = {
  readonly service: string;
  readonly mounts: readonly { readonly target: string }[];
  readonly createConfig: { readonly environment: readonly { readonly name: string }[] };
};

// Answers with its own name and the request target. A client that uses a proxy sends the whole URL as
// the target, and one that connects directly sends only the path, so the reply shows the route taken.
const ECHO_SERVER = `import http.server, os
class Echo(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = (os.environ["ECHO_NAME"] + " " + self.path).encode()
        self.send_response(200)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
http.server.ThreadingHTTPServer(("0.0.0.0", 8080), Echo).serve_forever()
`;

const FETCH_ALL = `import json, sys, urllib.request
print(json.dumps([urllib.request.urlopen(url, timeout=20).read().decode() for url in sys.argv[1:]]))
`;

const echoService = (name: string) => `  ${name}:
    type: lando
    image: python:3.12-slim
    command: ["python", "/app/echo.py"]
    environment:
      ECHO_NAME: ${name}
    endpoints:
      - http:8080
`;

export const cases: readonly GuideCase[] = [
  {
    id: "inherit-precedence",
    reason:
      "A service's own inherit wins, then the app's serviceDefaults, the environment, and config.yml, and a Compose service takes only its own",
    tags: ["config", "security", "ca"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const machine = join(context.testDir, "machine");
        const ca = join(machine, "corp.pem");
        const write = (file: string, text: string) => Effect.promise(() => Bun.write(file, text));
        yield* write(ca, testCaPem(0));

        const check = Effect.fnUntraced(function* (
          step: { readonly config?: string; readonly env?: Record<string, string>; readonly app?: string },
          expected: { readonly ca: boolean; readonly proxy: boolean },
        ) {
          yield* write(join(machine, "config.yml"), step.config ?? "");
          yield* write(
            join(context.testDir, ".lando.yml"),
            `name: inherit
${step.app ?? ""}services:
  web:
    type: node:22
  opposite:
    type: node:22
    tls:
      ca:
        inherit: ${!expected.ca}
    outboundProxy:
      inherit: ${!expected.proxy}
  raw:
    type: compose
    image: nginx:alpine
  asking:
    type: compose
    image: nginx:alpine
    tls:
      ca:
        inherit: true
    outboundProxy:
      inherit: true
`,
          );
          const run = yield* context.runCli("lando info --create-config --format=json", {
            env: {
              LANDO_USER_CONF_ROOT: machine,
              LANDO_TLS_CA_CERTS: JSON.stringify([ca]),
              HTTPS_PROXY: "http://proxy.corp.example:8080",
              ...step.env,
            },
          });
          expect(run.exitCode, run.stdout + run.stderr).toBe(0);
          const services: readonly ServiceInfo[] = JSON.parse(run.stdout).result.services;
          const got = services.map(({ service, mounts, createConfig }) => [
            service,
            {
              ca: mounts.some(({ target }) => target.startsWith("/usr/local/share/ca-certificates/")),
              proxy: createConfig.environment.some(({ name }) => name === "HTTPS_PROXY"),
            },
          ]);
          expect(Object.fromEntries(got)).toEqual({
            web: expected,
            opposite: { ca: !expected.ca, proxy: !expected.proxy },
            raw: { ca: false, proxy: false },
            asking: { ca: true, proxy: true },
          });
        });

        const config = defaults(false, true);
        const env = {
          LANDO_SERVICE_DEFAULTS_TLS_CA_INHERIT: "true",
          LANDO_SERVICE_DEFAULTS_OUTBOUND_PROXY_INHERIT: "false",
        };
        yield* check({}, { ca: true, proxy: false });
        yield* check({ config }, { ca: false, proxy: true });
        yield* check({ config, env }, { ca: true, proxy: false });
        yield* check({ config, env, app: defaults(false, true) }, { ca: false, proxy: true });
      }),
  },
  {
    id: "service-proxy-bypasses-app-names",
    reason:
      "A service with an injected proxy reaches its siblings and itself directly and everything else through the proxy (#2346)",
    tags: ["config", "networking", "proxy"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 300_000,
    run: (context) =>
      Effect.gen(function* () {
        const appName = `svcproxy-${crypto.randomUUID().slice(0, 8)}`;
        const appDir = join(context.testDir, "service-proxy");
        yield* Effect.promise(async () => {
          await mkdir(appDir, { recursive: true });
          await Bun.write(join(appDir, "echo.py"), ECHO_SERVER);
          await Bun.write(join(appDir, "fetch.py"), FETCH_ALL);
          await Bun.write(
            join(appDir, ".lando.yml"),
            `name: ${appName}\nrouter:\n  enabled: false\nservices:\n${echoService("client")}${echoService("corp")}`,
          );
        });

        const run = Effect.fnUntraced(function* (command: string, enter?: string) {
          const result = yield* context.runCli(command, {
            env: {
              HTTP_PROXY: "http://corp:8080",
              LANDO_SERVICE_DEFAULTS_OUTBOUND_PROXY_INHERIT: "true",
            },
            ...(enter === undefined ? {} : { enter }),
          });
          expect(result.exitCode, result.stderr || result.stdout).toBe(0);
          return result.stdout.trim();
        });

        yield* run("lando --version", "service-proxy");
        yield* Effect.addFinalizer(() => run("lando destroy --yes --volumes").pipe(Effect.orDie));
        yield* run("lando start --format=json");

        const replies = yield* run(
          `lando exec client -- python /app/fetch.py http://localhost:8080/ http://127.0.0.1:8080/ http://corp:8080/ http://corp.${appName}.internal:8080/ http://outside.example/page`,
        );
        expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))(replies)).toEqual(
          ["client /", "client /", "corp /", "corp /", "corp http://outside.example/page"],
        );
      }),
  },
  {
    id: "setup-shares-network-ca",
    reason:
      "On a network that re-signs HTTPS, setup reports the CA when it cannot ask, and --yes saves it so later runs trust it",
    tags: ["config", "setup", "ca"],
    layer: "scenario",
    // SSL_CERT_FILE adds a root to the store Bun reads only on Linux.
    platforms: ["linux"],
    run: ({ testDir }) =>
      Effect.gen(function* () {
        const ca = makeMintingCertificateAuthority({ rootName: "Example Corp Root CA" });
        const proxy = yield* acquireInterceptingProxy(ca);
        const { certificate } = yield* ca.root;
        const conf = join(testDir, "conf");
        yield* Effect.promise(async () => {
          await Bun.write(join(testDir, "computer-trusts.pem"), certificate);
          // The CA plugin downloads mkcert, which this proxy does not serve.
          await Bun.write(join(conf, "config.yml"), 'disablePlugins: ["@lando/ca-mkcert"]\n');
        });
        const setup = Effect.fnUntraced(function* (flag: string) {
          const child = Bun.spawn({
            cmd: [
              process.execPath,
              "--no-env-file",
              resolve(import.meta.dirname, "../../../core/bin/lando.ts"),
              "setup",
              flag,
              "--skip-provider",
              "--skip-proxy",
              "--skip-install-ca",
              "--skip-file-sync",
              "--skip-shell-integration",
              "--format=json",
            ],
            cwd: testDir,
            env: {
              PATH: process.env.PATH,
              HOME: testDir,
              XDG_CONFIG_HOME: join(testDir, "xdg"),
              LANDO_USER_CONF_ROOT: conf,
              LANDO_USER_DATA_ROOT: join(testDir, "data"),
              LANDO_USER_CACHE_ROOT: join(testDir, "cache"),
              LANDO_SYSTEM_PLUGIN_ROOT: join(testDir, "system-plugins"),
              SSL_CERT_FILE: join(testDir, "computer-trusts.pem"),
              HTTPS_PROXY: proxy.url,
            },
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => child.kill()));
          const [exitCode, stdout, stderr] = yield* Effect.promise(() =>
            Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]),
          );
          expect(exitCode, stderr || stdout).toBe(0);
          return JSON.parse(stdout);
        });

        const warning = { code: "LANDO_NETWORK_CA_NOT_SHARED", context: { ca: "Example Corp Root CA" } };
        const unasked = yield* setup("--no-interactive");
        expect(unasked.warnings).toContainEqual(expect.objectContaining(warning));
        expect(unasked.result.caInheritConfigured).toBe(false);
        expect(yield* Effect.promise(() => readdir(conf))).toEqual(["config.yml"]);

        const accepted = yield* setup("--yes");
        expect(accepted.warnings).toEqual([]);
        expect(accepted.result.caInheritConfigured).toBe(true);
        const [saved] = yield* Effect.promise(() => readdir(join(conf, "certs")));
        expect(yield* Effect.promise(() => Bun.file(join(conf, "certs", saved ?? "")).text())).toBe(
          certificate,
        );

        const later = yield* setup("--no-interactive");
        expect(later.warnings).toEqual([]);
        expect(later.result.caInheritConfigured).toBe(true);
      }),
  },
];
