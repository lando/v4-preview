import { expect } from "bun:test";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect, Schedule, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import { RunOf, envelopeOf, podman, runWith } from "./secret-case-support.ts";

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

const REPORT = `for file in /run/secrets/API_KEY /etc/app/dsn /run/secrets/tls/cert.pem /run/secrets/token; do
  echo "$(stat -c '%a %u:%g' "$file") $(sha256sum < "$file" | cut -d' ' -f1) $file"
done`;

const landofile = `name: ${APP}
runtime: 4
primary: web
secrets:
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
      - '\${secret:API_KEY}'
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
    schedule:
      - name: report
        every: "@yearly"
        run: ${JSON.stringify(REPORT)}
`;

const Container = Schema.fromJsonString(
  Schema.Struct({ Config: Schema.Struct({ Env: Schema.Array(Schema.String) }) }),
);

/** What each service holds, from inside it: digests, because Lando masks the values themselves. */
const delivered = (sources: typeof FIRST | typeof SECOND) =>
  [
    [`444 0:0 ${sha256Hex(sources.LANDO_SECRET_API_KEY)}`, "/run/secrets/API_KEY"],
    [
      `400 1000:1000 ${sha256Hex(`postgres://app:${sources.LANDO_SECRET_DB_PASSWORD}@db/app`)}`,
      "/etc/app/dsn",
    ],
    [`440 0:1000 ${sha256Hex(CERTIFICATE)}`, "/run/secrets/tls/cert.pem"],
    [`444 0:0 ${sha256Hex(sources.SECRET_FILES_LIVE_TOKEN)}`, "/run/secrets/token"],
  ].map(([facts, path]) => `${facts} ${path}`);

const ROTATION_APP = "rotated-secret-live";
const FIRST_TOKEN = "first-rotated-token-canary";
const SECOND_TOKEN = "second-rotated-token-canary";
const rotationLandofile = `name: ${ROTATION_APP}
runtime: 4
primary: printer
secrets:
  token:
    file: ./token.txt
  steady:
    file: ./steady.txt
services:
  printer:
    type: compose
    image: alpine:3.22
    command: ["sh", "-c", "echo token is $(cat /run/secrets/token); exec sleep infinity"]
    secrets:
      - token
  other:
    type: compose
    image: alpine:3.22
    command: ["sh", "-c", "until [ -e /tmp/crash ]; do sleep 1; done; rm /tmp/crash; exit 1"]
    restart: on-failure
    secrets:
      - source: steady
        target: token
`;

export const cases: readonly GuideCase[] = [
  {
    id: "secret-files-live",
    reason:
      "Services running as a normal user read secrets as files; the values stay out of the environment and the output, and a start after a rotation delivers the current ones (#1673, #3979)",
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
        for (const path of ["/run/secrets/API_KEY", "/run/secrets/token"])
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
          { target: "/run/secrets/API_KEY", name: "API_KEY", source: "content" },
          { target: "/run/secrets/tls/cert.pem", name: "cert", source: "file" },
          { target: "/run/secrets/token", name: "token", source: "environment" },
        ]);

        const job = yield* withoutSources("lando schedule:run report");
        expect(job.split("\n")).toEqual(expect.arrayContaining(delivered(FIRST)));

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
    id: "rotated-secret-file-live",
    reason:
      "A rotated secret file replaces only its own container, a missing one stops nothing, and the log of a service that prints its secret shows neither value",
    tags: ["secrets"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const cli = runWith(context, {});
        const token = join(context.testDir, "token.txt");
        const rotate = (value: string) => Effect.promise(() => Bun.write(token, value));
        const container = Effect.fnUntraced(function* (service: string) {
          const body = yield* podman(`/v1.41/containers/lando-${ROTATION_APP}--${service}/json`);
          return Schema.decodeUnknownSync(RunOf)(body.toString());
        });
        const held = (service: string) =>
          cli(["exec", "--service", service, "--", "sh", "-c", "sha256sum < /run/secrets/token"]).pipe(
            Effect.map((text) => text.split(" ")[0]),
          );
        const logs = Effect.fnUntraced(function* () {
          const text = yield* cli("lando logs --service printer");
          expect(text).toContain("token is [redacted]");
          for (const value of [FIRST_TOKEN, SECOND_TOKEN]) expect(text).not.toContain(value);
        });

        yield* rotate(FIRST_TOKEN);
        yield* Effect.promise(async () => {
          await Bun.write(join(context.testDir, "steady.txt"), FIRST_TOKEN);
          await Bun.write(join(context.testDir, ".lando.yml"), rotationLandofile);
        });
        yield* Effect.addFinalizer(() => cli("lando destroy --yes --volumes").pipe(Effect.orDie));
        yield* cli("lando start --format=json");
        const first = yield* container("printer");
        const other = yield* container("other");
        yield* logs();

        yield* cli("lando restart --format=json");
        expect((yield* container("printer")).Id).toBe(first.Id);

        yield* rotate(SECOND_TOKEN);
        const kept = envelopeOf(yield* cli("lando start --format=json"));
        expect(kept.warnings).toMatchObject([
          { code: "LANDO_SECRET_FILE_STALE", context: { service: "printer", files: "token" } },
        ]);
        expect((yield* container("printer")).Id).toBe(first.Id);
        expect(yield* held("printer")).toBe(sha256Hex(FIRST_TOKEN));

        const restarted = yield* context.runCli("lando restart");
        expect(restarted.exitCode, restarted.stderr).toBe(0);
        expect(restarted.stdout + restarted.stderr).toContain(
          "Lando replaced printer's container because the value of a secret file changed.",
        );
        expect((yield* container("printer")).Id).not.toBe(first.Id);
        expect((yield* container("other")).Id).toBe(other.Id);
        expect(yield* held("printer")).toBe(sha256Hex(SECOND_TOKEN));
        yield* logs();

        yield* Effect.promise(() => unlink(token));
        const running = yield* container("printer");
        for (const command of [
          "lando restart",
          "lando restart --service printer",
          "lando rebuild --yes",
          "lando rebuild --yes --service printer",
        ]) {
          const failed = yield* context.runCli(`${command} --format=json`);
          expect(failed.exitCode, command).not.toBe(0);
          expect(failed.stdout + failed.stderr, command).toContain("SecretNotFoundError");
          expect(yield* container("printer"), command).toEqual(running);
        }
      }),
  },
  {
    id: "engine-restarted-secret-file-live",
    reason: "A container the engine restarts by itself still has its secret file",
    tags: ["secrets"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const cli = runWith(context, {});
        const path = `/v1.41/containers/lando-${ROTATION_APP}--other/json`;
        const observe = podman(path).pipe(
          Effect.map((body) => Schema.decodeUnknownSync(RunOf)(body.toString())),
        );
        yield* Effect.promise(async () => {
          for (const file of ["token.txt", "steady.txt"])
            await Bun.write(join(context.testDir, file), FIRST_TOKEN);
          await Bun.write(join(context.testDir, ".lando.yml"), rotationLandofile);
        });
        yield* Effect.addFinalizer(() => cli("lando destroy --yes --volumes").pipe(Effect.orDie));
        yield* cli("lando start --format=json");
        const before = yield* observe;

        yield* cli(["exec", "--service", "other", "--", "touch", "/tmp/crash"]);
        const after = yield* observe.pipe(
          Effect.repeat({
            schedule: Schedule.spaced("250 millis"),
            until: ({ State }) => State.Running && State.StartedAt !== before.State.StartedAt,
          }),
          Effect.timeout("60 seconds"),
        );

        expect(after.Id).toBe(before.Id);
        const text = yield* cli([
          "exec",
          "--service",
          "other",
          "--",
          "sh",
          "-c",
          "sha256sum < /run/secrets/token",
        ]);
        expect(text.split(" ")[0]).toBe(sha256Hex(FIRST_TOKEN));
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
services:
  web:
    type: node:22
    secrets:
      - source: '\${secret:API_KEY}'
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
  {
    id: "secret-entry-with-text-around-it",
    reason: "Lint names the entry that puts text around a reference, and says where such text goes.",
    tags: ["secrets"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: secret-with-text
runtime: 4
services:
  web:
    type: node:22
    secrets:
      - 'user:\${secret:API_KEY}'
`,
          ),
        );
        const lint = yield* context.runCli(
          `lando app:config:lint --jq '[.result.violations[] | select(.severity == "error") | {path, message, suggestion}]'`,
        );
        expect(lint.exitCode).toBe(1);
        expect(JSON.parse(lint.stdout)).toEqual([
          {
            path: ["services", "web", "secrets", 0],
            message: "Service web mixes a secret reference with other text.",
            suggestion: expect.stringContaining("declare a top-level secret with that text as its content"),
          },
        ]);
      }),
  },
];
