import { expect } from "bun:test";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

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
        expect((yield* context.runCli("lando app:trust")).exitCode).toBe(0);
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
];
