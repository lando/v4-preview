import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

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
    image: python:3.12-alpine
    command: ["python", "/app/echo.py"]
    environment:
      ECHO_NAME: ${name}
    endpoints:
      - http:8080
`;

export const cases: ReadonlyArray<GuideCase> = [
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
              LANDO_NETWORK_PROXY_INJECT_INTO_SERVICES: "true",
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
];
