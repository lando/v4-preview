import { expect } from "bun:test";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

const APP = "secret-files-live";
const WITHOUT_SOURCES = {
  LANDO_SECRET_API_KEY: undefined,
  LANDO_SECRET_DB_PASSWORD: undefined,
  SECRET_FILES_LIVE_TOKEN: undefined,
} as const;
const FIRST = {
  LANDO_SECRET_API_KEY: "first-api-key-canary",
  LANDO_SECRET_DB_PASSWORD: "first-password-canary",
  SECRET_FILES_LIVE_TOKEN: "first-token-canary",
} as const;
const SECOND = {
  LANDO_SECRET_API_KEY: "second-api-key-canary",
  LANDO_SECRET_DB_PASSWORD: "second-password-canary",
  SECRET_FILES_LIVE_TOKEN: "second-token-canary",
} as const;
const CERTIFICATE = "first line of a file canary\nsecond line of a file canary\n";

const landofile = `name: ${APP}
runtime: 4
primary: web
secrets:
  api_key:
    content: "\${secret:API_KEY}"
  dsn:
    content: "postgres://app:\${secret:DB_PASSWORD}@db/app"
  cert:
    file: ./cert.pem
  token:
    environment: SECRET_FILES_LIVE_TOKEN
services:
  web: &web
    type: compose
    image: alpine:3.22
    user: "1000:1000"
    command: sleep infinity
    secrets:
      - api_key
      - source: dsn
        target: /etc/app/dsn
        uid: 1000
        gid: 1000
        mode: 0400
      - source: cert
        target: tls/cert.pem
        gid: 1000
        mode: 0440
      - token
  sealed:
    <<: *web
    read_only: true
`;

const Container = Schema.fromJsonString(
  Schema.Struct({ Config: Schema.Struct({ Env: Schema.Array(Schema.String) }) }),
);

const runWith = (context: ScenarioContext, env: Readonly<Record<string, string | undefined>>) =>
  Effect.fnUntraced(function* (command: string | readonly string[]) {
    const run = yield* context.runCli(command, { env });
    expect(run.exitCode, `${run.command.join(" ")}\n${run.stderr}${run.stdout.slice(0, 2400)}`).toBe(0);
    return run.stdout;
  });

/** What each service holds, from inside it: digests, because Lando masks the values themselves. */
const delivered = (sources: typeof FIRST | typeof SECOND) =>
  [
    [`444 0:0 ${sha256Hex(sources.LANDO_SECRET_API_KEY)}`, "/run/secrets/api_key"],
    [
      `400 1000:1000 ${sha256Hex(`postgres://app:${sources.LANDO_SECRET_DB_PASSWORD}@db/app`)}`,
      "/etc/app/dsn",
    ],
    [`440 0:1000 ${sha256Hex(CERTIFICATE)}`, "/run/secrets/tls/cert.pem"],
    [`444 0:0 ${sha256Hex(sources.SECRET_FILES_LIVE_TOKEN)}`, "/run/secrets/token"],
  ].map(([facts, path]) => `${facts} ${path}`);

const REPORT = `for file in /run/secrets/api_key /etc/app/dsn /run/secrets/tls/cert.pem /run/secrets/token; do
  echo "$(stat -c '%a %u:%g' "$file") $(sha256sum < "$file" | cut -d' ' -f1) $file"
done`;

export const cases: readonly GuideCase[] = [
  {
    id: "secret-files-live",
    reason:
      "Services running as a normal user read secrets as files; the values stay out of the environment and the output, and each start delivers the current ones (#1673, #3979)",
    tags: ["secrets"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const withFirst = runWith(context, FIRST);
        const withSecond = runWith(context, SECOND);
        const withoutSources = runWith(context, WITHOUT_SOURCES);
        const files = Effect.fnUntraced(function* (service: string) {
          const report = yield* withoutSources(["exec", "--service", service, "--", "sh", "-c", REPORT]);
          return report.trim().split("\n");
        });

        yield* Effect.promise(async () => {
          await Bun.write(join(context.testDir, ".lando.yml"), landofile);
          await Bun.write(join(context.testDir, "cert.pem"), CERTIFICATE);
        });
        yield* Effect.addFinalizer(() => withoutSources("lando destroy --yes --volumes").pipe(Effect.orDie));
        yield* withFirst("lando start --format=json");

        for (const service of ["web", "sealed"]) {
          expect(yield* files(service), service).toEqual(delivered(FIRST));

          const leaked = yield* withoutSources([
            "exec",
            "--service",
            service,
            "--",
            "sh",
            "-c",
            "printenv | grep -c canary || true",
          ]);
          expect(leaked.trim(), service).toBe("0");
          const inspected = yield* Effect.promise(async () => {
            const url = `http://podman/v5.0.0/libpod/containers/lando-${APP}--${service}/json`;
            const response = await fetch(url, { unix: process.env.LANDO_TEST_PODMAN_SOCKET ?? "" });
            return response.text();
          });
          const { Config } = Schema.decodeUnknownSync(Container)(inspected);
          expect(Config.Env.length, service).toBeGreaterThan(0);
          expect(inspected.includes("canary"), service).toBe(false);
        }

        // Neither process below has the sources, so it can only learn the values from the container.
        for (const path of ["/run/secrets/api_key", "/run/secrets/token"])
          expect((yield* withoutSources(["exec", "--service", "web", "--", "cat", path])).trim()).toBe(
            "[redacted]",
          );
        const composed = yield* withoutSources(["exec", "--service", "web", "--", "cat", "/etc/app/dsn"]);
        expect(composed.trim()).toBe("postgres://app:[redacted]@db/app");
        const lines = yield* withoutSources([
          "exec",
          "--service",
          "web",
          "--",
          "cat",
          "/run/secrets/tls/cert.pem",
        ]);
        expect(lines).not.toContain("canary");

        const info = yield* withoutSources(
          `lando info --jq '[.result.services[] | select(.service == "web") | .secretFiles[]]'`,
        );
        expect(JSON.parse(info)).toEqual([
          { target: "/etc/app/dsn", name: "dsn", source: "content" },
          { target: "/run/secrets/api_key", name: "api_key", source: "content" },
          { target: "/run/secrets/tls/cert.pem", name: "cert", source: "file" },
          { target: "/run/secrets/token", name: "token", source: "environment" },
        ]);

        yield* withoutSources("lando stop --format=json");
        yield* withSecond("lando start --format=json");
        for (const service of ["web", "sealed"])
          expect(yield* files(service), service).toEqual(delivered(SECOND));

        yield* withFirst("lando restart --format=json");
        for (const service of ["web", "sealed"])
          expect(yield* files(service), service).toEqual(delivered(FIRST));

        yield* withoutSources("lando stop --format=json");
        const missing = yield* context.runCli("lando start --format=json", { env: WITHOUT_SOURCES });
        expect(missing.exitCode).not.toBe(0);
        expect(missing.stdout + missing.stderr).toContain("SecretNotFoundError");
      }),
  },
  {
    id: "secret-file-beneath-app-mount",
    reason: "A secret file the app mount would hide, or write into the project, is refused at lint.",
    tags: ["secrets"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: secret-file-covered
runtime: 4
secrets:
  api_key:
    content: "\${secret:API_KEY}"
services:
  web:
    type: node:22
    secrets:
      - source: api_key
        target: /app/.secrets/api_key
`,
          ),
        );
        const lint = yield* context.runCli(
          `lando app:config:lint --jq '[.result.violations[] | select(.severity == "error") | .path]'`,
        );
        expect(lint.exitCode).toBe(1);
        expect(JSON.parse(lint.stdout)).toEqual([["services", "web", "secrets", 0]]);
      }),
  },
];
