import { expect } from "bun:test";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ScenarioContext } from "@lando/core/testing";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect, Schedule, Schema } from "effect";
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

const REPORT = `for file in /run/secrets/api_key /etc/app/dsn /run/secrets/tls/cert.pem /run/secrets/token; do
  echo "$(stat -c '%a %u:%g' "$file") $(sha256sum < "$file" | cut -d' ' -f1) $file"
done`;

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
    schedule:
      - name: report
        every: "@yearly"
        run: ${JSON.stringify(REPORT)}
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

const BUILD_APP = "build-secrets-live";

const buildLandofile = (reference: string) => `name: ${BUILD_APP}
runtime: 4
primary: steps
secrets:
  api_key:
    content: "\${secret:${reference}}"
services:
  steps:
    type: compose
    image: alpine:3.22
    user: "1000:1000"
    command: sleep infinity
    build:
      secrets:
        - source: api_key
          target: npm
          uid: 1000
          gid: 1000
          mode: 0400
      artifact: |
        echo "step $(id -u) read $(cat /run/secrets/npm)."
        sha256sum < /run/secrets/npm | cut -d' ' -f1 > /tmp/digest
  dockerfile:
    type: compose
    command: sleep infinity
    build:
      context: ./image
      secrets:
        - api_key
`;
const DOCKERFILE = `FROM alpine:3.22
RUN adduser -D -u 1000 app
USER app
RUN --mount=type=secret,id=api_key,uid=1000 echo "dockerfile $(id -u) read $(cat /run/secrets/api_key)." && sha256sum < /run/secrets/api_key | cut -d' ' -f1 > /tmp/digest
COPY . /context
`;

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
const RunOf = Schema.fromJsonString(
  Schema.Struct({
    Id: Schema.String,
    State: Schema.Struct({ Running: Schema.Boolean, StartedAt: Schema.String }),
  }),
);

const podman = (path: string) =>
  Effect.promise(async () => {
    const response = await fetch(`http://podman${path}`, {
      unix: process.env.LANDO_TEST_PODMAN_SOCKET ?? "",
    });
    expect(response.status, path).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  });
const ImageOf = Schema.fromJsonString(Schema.Struct({ Image: Schema.String }));

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject));
const quotedPassword = "pw with 'quotes' $HOME *";
const quotedEnv = { LANDO_SECRET_DB_PASSWORD: quotedPassword };

const decodeLint = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ result: Schema.Struct({ violations: Schema.Array(Schema.JsonObject) }) }),
  ),
);
const errorsIn = (stdout: string) =>
  decodeLint(stdout).result.violations.filter(({ severity }) => severity === "error");

const appWith = (tooling: string) => `name: secret-command-cases
services:
  db:
    type: postgres:17
    creds:
      password: '\${secret:DB_PASSWORD}'
tooling:
  unrelated:
    service: ":host"
    cmd: echo unrelated
${tooling}`;

export const cases: readonly GuideCase[] = [
  {
    id: "database-password-reaches-the-command",
    reason: "A task command gets the exact secret-backed password while its output stays masked (#4103)",
    tags: ["secrets", "tooling"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            appWith(`  save:
    service: ":host"
    cmd: echo {{ services.db.creds.password }} > saved.txt
  show:
    service: ":host"
    cmd: echo before-{{ services.db.creds.password }}-after
`),
          ),
        );
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(decodeJson(lint.stdout).result).toMatchObject({ valid: true });
        expect(errorsIn(lint.stdout)).toEqual([]);
        const config = yield* context.runCli("lando app:config --format=json", { env: quotedEnv });
        expect(config.stdout).toContain("{{ services.db.creds.password }}");
        expect(config.stdout).not.toContain(quotedPassword);

        const save = yield* context.runCli("lando save --trust-project", { env: quotedEnv });
        expect(save.exitCode, save.stderr).toBe(0);
        expect(yield* Effect.promise(() => Bun.file(join(context.testDir, "saved.txt")).text())).toBe(
          `${quotedPassword}\n`,
        );
        const show = yield* context.runCli("lando show --trust-project", { env: quotedEnv });
        expect(show.exitCode, show.stderr).toBe(0);
        expect(show.stdout).toContain("before-[redacted]-after");
        expect(show.stdout + show.stderr).not.toContain(quotedPassword);
      }),
  },
  {
    id: "built-text-stays-out-of-commands",
    reason: "Text built from a secret is refused in one command without stopping the app or its other tasks",
    tags: ["secrets", "tooling", "lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            appWith(`  connect:
    service: ":host"
    cmd: echo {{ url.encodeComponent(services.db.creds.password) }}
`),
          ),
        );
        const message =
          "The expression at tooling.connect.cmd builds text around a secret, and a command can take only the secret itself.";
        const fix =
          "Set tooling.connect.env.DB_PASSWORD to {{ url.encodeComponent(services.db.creds.password) }} and write $DB_PASSWORD in the command. The shell reads it when the task runs.";
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode).toBe(1);
        expect(errorsIn(lint.stdout)).toMatchObject([
          { path: ["tooling", "connect", "cmd"], message, suggestion: fix },
        ]);
        const refresh = yield* context.runCli("lando app:cache:refresh");
        expect(refresh.exitCode, refresh.stderr).toBe(0);
        const unrelated = yield* context.runCli("lando unrelated --trust-project", { env: quotedEnv });
        expect(unrelated.stdout).toContain("unrelated");
        const connect = yield* context.runCli("lando connect --format=json --trust-project", {
          env: quotedEnv,
        });
        expect(connect.exitCode).toBe(1);
        expect(decodeJson(connect.stdout).error).toMatchObject({
          _tag: "ToolingCompileError",
          message,
          remediation: fix,
        });
      }),
  },
  {
    id: "argv-password-names-the-binding",
    reason: "A list command that reads a secret-backed password fails with the env value to set",
    tags: ["secrets", "tooling", "lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            appWith(`  connect:
    service: db
    cmd: ["psql", "{{ services.db.creds.password }}"]
`),
          ),
        );
        const message = "This expression reads a secret, and tooling.connect.cmd[1] can't hold one.";
        const fix = expect.stringContaining(
          "Set tooling.connect.env.DB_PASSWORD to {{ services.db.creds.password }}",
        );
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(errorsIn(lint.stdout)).toMatchObject([
          { path: ["tooling", "connect", "cmd", 1], message, suggestion: fix },
        ]);
        const refresh = yield* context.runCli("lando app:cache:refresh --format=json");
        expect(decodeJson(refresh.stdout).error).toMatchObject({
          _tag: "ConfigExpressionError",
          message,
          remediation: fix,
        });
      }),
  },
  {
    id: "build-secrets-live",
    reason:
      "A Dockerfile and a build step read a stored secret as a normal user; the value stays out of the image, its history, and the output, and only a changed reference rebuilds (#1994)",
    tags: ["secrets"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const withFirst = runWith(context, FIRST);
        const withSecond = runWith(context, SECOND);
        const withoutSources = runWith(context, WITHOUT_SOURCES);
        const landofilePath = join(context.testDir, ".lando.yml");
        const services = ["steps", "dockerfile"] as const;
        const image = Effect.fnUntraced(function* (service: string) {
          const container = yield* podman(`/v1.41/containers/lando-${BUILD_APP}--${service}/json`);
          return Schema.decodeUnknownSync(ImageOf)(container.toString()).Image;
        });
        const digest = (service: string) =>
          withoutSources(["exec", "--service", service, "--", "cat", "/tmp/digest"]).pipe(
            Effect.map((text) => text.trim()),
          );

        yield* Effect.promise(async () => {
          await Bun.write(landofilePath, buildLandofile("API_KEY"));
          await Bun.write(join(context.testDir, "image", "Dockerfile"), DOCKERFILE);
        });
        yield* Effect.addFinalizer(() => withoutSources("lando destroy --yes --volumes").pipe(Effect.orDie));
        const output = yield* withFirst("lando start --format=json");

        expect(output).toContain("step 1000 read [redacted].");
        expect(output).toContain("dockerfile 1000 read [redacted].");
        expect(output).not.toContain(FIRST.LANDO_SECRET_API_KEY);
        const built = new Map<string, string>();
        for (const service of services) {
          expect(yield* digest(service), service).toBe(sha256Hex(FIRST.LANDO_SECRET_API_KEY));
          const id = yield* image(service);
          built.set(service, id);
          const history = yield* podman(`/v1.41/images/${id}/history`);
          const exported = yield* podman(`/v1.41/images/${id}/get`);
          for (const [place, bytes] of [
            ["history", history],
            ["image", exported],
          ] as const) {
            expect(bytes.length, `${service} ${place}`).toBeGreaterThan(0);
            for (const text of [FIRST.LANDO_SECRET_API_KEY, ".lando-secret-"])
              expect(bytes.includes(text), `${service} ${place} holds ${text}`).toBe(false);
          }
          // The search above would find the value: the digest a step wrote is there.
          expect(exported.includes(sha256Hex(FIRST.LANDO_SECRET_API_KEY)), service).toBe(true);
        }

        yield* withoutSources("lando stop --format=json");
        yield* withSecond("lando start --format=json");
        for (const service of services) expect(yield* image(service), service).toBe(built.get(service) ?? "");

        yield* Effect.promise(() => Bun.write(landofilePath, buildLandofile("DB_PASSWORD")));
        yield* withSecond("lando start --format=json");
        for (const service of services) {
          expect(yield* image(service), service).not.toBe(built.get(service) ?? "");
          expect(yield* digest(service), service).toBe(sha256Hex(SECOND.LANDO_SECRET_DB_PASSWORD));
        }
      }),
  },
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
        yield* cli("lando start --format=json");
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
