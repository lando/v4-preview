import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const TOKEN = "private-composer-canary";

/** The settings the guide shows, against a repository that answers only to the token. */
const landofile = `name: private-composer-live
primary: appserver
secrets:
  composer_auth:
    content: '{"http-basic": {"repo:8000": {"username": "ci", "password": "\${secret:COMPOSER_TOKEN}"}}}'
services:
  repo:
    type: compose
    image: python:3.12-alpine
    command: python -u /srv/repo.py
    environment:
      TOKEN: "\${secret:COMPOSER_TOKEN}"
    healthcheck:
      test: [CMD, python, -c, "import socket; socket.create_connection(('127.0.0.1', 8000))"]
      interval: 1s
      retries: 30
    mounts:
      - type: inline
        target: /srv/repo.py
        content: |
          import base64, http.server, json, os
          expected = "Basic " + base64.b64encode(("ci:" + os.environ["TOKEN"]).encode()).decode()
          package = {"name": "acme/private", "version": "1.0.0", "type": "metapackage"}
          class Repository(http.server.BaseHTTPRequestHandler):
              def do_GET(self):
                  allowed = self.headers.get("Authorization") == expected
                  self.send_response(200 if allowed else 401)
                  self.end_headers()
                  if allowed:
                      self.wfile.write(json.dumps({"packages": {"acme/private": {"1.0.0": package}}}).encode())
          http.server.HTTPServer(("", 8000), Repository).serve_forever()
  appserver:
    type: php:8.3
    tls:
      cert: false
    routes: []
    depends_on:
      repo:
        condition: service_healthy
    environment:
      COMPOSER_HOME: /run/secrets/composer
    secrets:
      - source: composer_auth
        target: composer/auth.json
    build:
      app:
        - composer install --no-interaction --no-progress --no-dev
`;

const composerJson = {
  name: "acme/site",
  repositories: [{ type: "composer", url: "http://repo:8000" }, { "packagist.org": false }],
  require: { "acme/private": "1.0.0" },
  config: { "secure-http": false },
};

export const cases: readonly GuideCase[] = [
  {
    id: "private-packages-live",
    reason:
      "The documented COMPOSER_HOME secret file authenticates the build step and the built-in lando composer command (#1673)",
    tags: ["secrets", "composer"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const run = Effect.fnUntraced(function* (command: string | readonly string[]) {
          const result = yield* context.runCli(command, { env: { LANDO_SECRET_COMPOSER_TOKEN: TOKEN } });
          expect(result.stdout + result.stderr).not.toContain(TOKEN);
          return result;
        });
        const succeed = Effect.fnUntraced(function* (command: string | readonly string[]) {
          const result = yield* run(command);
          expect(result.exitCode, `${result.command.join(" ")}\n${result.stderr}${result.stdout}`).toBe(0);
          return result.stdout;
        });
        yield* Effect.promise(async () => {
          await Bun.write(join(context.testDir, ".lando.yml"), landofile);
          await Bun.write(join(context.testDir, "composer.json"), JSON.stringify(composerJson));
        });
        yield* Effect.addFinalizer(() => run("lando destroy --yes --volumes").pipe(Effect.orDie));
        yield* succeed("lando start --trust-project --format=json");

        const lock = yield* Effect.promise(() => Bun.file(join(context.testDir, "composer.lock")).json());
        expect(lock.packages).toMatchObject([{ name: "acme/private", version: "1.0.0" }]);
        yield* succeed("lando composer update --dry-run");
        expect(yield* succeed("lando composer --version")).toContain("Composer version");
        expect(yield* succeed("lando composer config http-basic.repo:8000")).toContain(
          '{"username":"ci","password":"[redacted]"}',
        );

        const anonymous = yield* run(
          "lando exec appserver -- env COMPOSER_HOME=/tmp/none composer update --dry-run --no-cache",
        );
        expect(anonymous.exitCode).not.toBe(0);
        expect(anonymous.stdout + anonymous.stderr).toContain("401");
        const globalInstall = yield* run("lando composer config --global sort-packages true");
        expect(globalInstall.exitCode).not.toBe(0);
      }),
  },
];
