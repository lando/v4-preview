import { expect } from "bun:test";
import { join } from "node:path";
import { Effect } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";

interface EventFinding {
  readonly rule: string;
  readonly reason: string;
  readonly path: readonly (string | number)[];
}

/** A value that reads the host is listed for approval, which is not a problem to fix. */
const reads = (...path: readonly (string | number)[]) =>
  expect.objectContaining({
    rule: "landofile.host-access",
    reason: "environment",
    severity: "info",
    source: expect.objectContaining({ path }),
  });

export const cases: readonly GuideCase[] = [
  {
    id: "authored-assignment-diagnostics",
    reason: "Locate an invalid override entry and treat text from the environment as data.",
    tags: ["lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const file = join(context.testDir, ".lando.yml");
        const app = "name: shop\nservices:\n  web:\n    image: alpine\n    ";
        yield* Effect.promise(() => Bun.write(file, `${app}environment: !override [BARE]\n`));
        const entry = yield* context.runCli("lando app:config:lint --format=json");
        expect(JSON.parse(entry.stdout).result.violations).toMatchObject([
          {
            path: ["services", "web", "environment", 0],
            reason: "environment.bare-entry",
            line: 5,
            column: 29,
            scopes: ["fragment", "effective"],
          },
        ]);
        yield* Effect.promise(() => Bun.write(file, `${app}init: "{{ env.LANDO_INIT_DATA }}"\n`));
        const data = yield* context.runCli("lando app:config:lint --format=json", {
          env: { LANDO_INIT_DATA: "{{ app.name }}" },
        });
        const { violations } = JSON.parse(data.stdout).result;
        expect(violations).toMatchObject([
          { path: ["services", "web", "init"], message: expect.stringContaining("Expected true, false") },
        ]);
        expect(violations[0].suggestion).toBeUndefined();
      }),
  },
  {
    id: "disabled-task-input",
    reason: "A disabled task refuses the step whatever its input, so lint and refresh report only that.",
    tags: ["lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const declared = `tooling:
  report:
    service: web
    cmd: "true"
    flags:
      level:
        choices: [short]
`;
        const layers = [
          { base: declared, main: "", local: "tooling:\n  report: false\n", task: "report", level: "short" },
          { base: "", main: "tooling:\n  report: false\n", local: "", task: "report", level: "short" },
          { base: "", main: "tooling:\n  mysql: false\n", local: "", task: "mysql", level: "short" },
          { base: "", main: `${declared}    disabled: true\n`, local: "", task: "report", level: "wrong" },
        ];
        for (const { base, main, local, task, level } of layers) {
          const files = {
            ".lando.base.yml": `name: disabled-task-input\n${base}`,
            ".lando.yml": `name: disabled-task-input
services:
  web:
    type: nginx
  db:
    type: mariadb
${main}events:
  post-start:
    - lando: app:${task}
      flags:
        level: ${level}
`,
            ".lando.local.yml": `name: disabled-task-input\n${local}`,
          };
          for (const [name, text] of Object.entries(files))
            yield* Effect.promise(() => Bun.write(join(context.testDir, name), text));
          const lint = yield* context.runCli("lando app:config:lint --format=json");
          const violations: readonly EventFinding[] = JSON.parse(lint.stdout).result.violations;
          expect(
            violations.filter(({ rule }) => rule === "landofile.event").map(({ reason }) => reason),
            lint.stdout,
          ).toEqual(["disabled-task"]);
          const refresh = yield* context.runCli("lando app:cache:refresh --format=json");
          const warnings: readonly {
            readonly code: string;
            readonly context: { readonly reason?: string };
          }[] = JSON.parse(refresh.stdout).warnings;
          expect(
            warnings
              .filter(({ code }) => code === "LANDO_EVENT_TARGET_INVALID")
              .map((warning) => warning.context.reason),
            refresh.stdout,
          ).toEqual(["disabled-task"]);
        }
      }),
  },
  {
    id: "command-input-left-to-the-run",
    reason: "Lint skips each value only the run can judge, and still checks what is beside it.",
    tags: ["lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          Bun.write(
            join(context.testDir, ".lando.yml"),
            `name: command-input-left-to-the-run
services:
  web:
    type: nginx
events:
  post-start:
    - lando: meta:recipes:describe
      args:
        ref: "{{ event.app.id }}"
    - lando: apps:list
      flags:
        status: "{{ event.app.id }}"
        nope: true
    - lando: db:snapshots:prune
      flags:
        yes: true
        keep-latest: -1
        nope: true
`,
          ),
        );
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode, lint.stdout).toBe(1);
        const violations: readonly EventFinding[] = JSON.parse(lint.stdout).result.violations;
        expect(
          violations
            .filter(({ rule }) => rule === "landofile.event")
            .map(({ reason, path }) => [reason, path.slice(2)]),
        ).toEqual([
          ["unknown-input", [1, "flags", "nope"]],
          ["unknown-input", [2, "flags", "nope"]],
        ]);
      }),
  },
  {
    id: "literal-shell-parameter",
    reason: "Verify environment-value warnings keep lint valid and apply only to whole bare values.",
    tags: ["lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const landofile = join(context.testDir, ".lando.yml");
        const fragment = join(context.testDir, "service-env.yml");
        yield* Effect.promise(() =>
          Bun.write(
            landofile,
            `name: literal-shell-parameter
includes: [service-env.yml]
services:
  web:
    type: nginx
    command: echo $HOME
`,
          ),
        );
        const env = { DB_HOST: "db.example.test", B: "list.example.test" };
        const lintConfig = () => context.runCli("lando app:config:lint --format=json", { env });
        const writeEnvironment = (entries: string) =>
          Effect.promise(() => Bun.write(fragment, `services:\n  web:\n    environment:\n${entries}\n`));
        const mapPath = ["services", "web", "environment", "DB_HOST"];
        const cases = [
          {
            entries: "      DB_HOST: $DB_HOST",
            path: mapPath,
            scalar: '"{{ env.DB_HOST }}"',
            prefix: "      DB_HOST: ",
            resolved: { DB_HOST: "db.example.test", GREETING: "hi $HOME", ESCAPED: "${DB_HOST}" },
            controls: '\n      GREETING: "hi $HOME"\n      ESCAPED: "$${DB_HOST}"',
          },
          {
            entries: "      - A=$B",
            path: ["services", "web", "environment", 0],
            scalar: '"A={{ env.B }}"',
            prefix: "      - ",
            resolved: { A: "list.example.test" },
            controls: "",
          },
        ];
        for (const { entries, path, scalar, prefix, resolved, controls } of cases) {
          yield* writeEnvironment(entries);
          const lint = yield* lintConfig();
          expect(lint.exitCode, lint.stdout).toBe(0);
          const { result } = JSON.parse(lint.stdout);
          expect(result.valid).toBe(true);
          expect(result.file).toBe(fragment);
          expect(result.violations).toEqual([
            expect.objectContaining({
              rule: "landofile.literal-shell-parameter",
              severity: "warning",
              scopes: ["fragment"],
              source: { file: fragment, layer: "canonical", path },
              path,
              suggestion: `If you meant your host's value, write ${scalar}.`,
            }),
          ]);
          yield* writeEnvironment(`${prefix}${scalar}${controls}`);
          const repaired = yield* lintConfig();
          expect(repaired.exitCode, repaired.stdout).toBe(0);
          expect(JSON.parse(repaired.stdout).result).toMatchObject({
            valid: true,
            violations: [reads(...path)],
          });
          const config = yield* context.runCli("lando app:config --format=json", { env });
          expect(config.exitCode, config.stdout).toBe(0);
          expect(JSON.parse(config.stdout).result.landofile.services.web.environment).toEqual(resolved);
        }
      }),
  },
  {
    id: "literal-label-and-command-arguments",
    reason: "Check the label repair while leaving dotenv, commands, URLs and embedded dollars alone.",
    tags: ["lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const env = { TEAM: "docs" };
        yield* Effect.promise(() => Bun.write(join(context.testDir, "Dockerfile"), "FROM alpine:3\n"));
        const lint = (team: string) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              Bun.write(
                join(context.testDir, ".lando.yml"),
                `name: literal-label
services:
  web:
    type: compose
    build:
      args:
        TAG: pre-$TAG-post
    labels:
      team: ${team}
    dotenv:
      values:
        APP_URL: $APP_URL
    command: ["sh", "-c", "echo $HOME"]
    healthcheck:
      kind: http
      url: https://example.invalid/$PATH
tooling:
  show:
    cmd: [echo, $HOME]
`,
              ),
            );
            const report = yield* context.runCli("lando app:config:lint --format=json", { env });
            expect(report.exitCode, report.stdout).toBe(0);
            const { result } = JSON.parse(report.stdout);
            expect(result.valid).toBe(true);
            expect(result.skipped).toBeUndefined();
            return result.violations;
          });
        const repair = '"{{ env.TEAM }}"';
        expect(yield* lint("$TEAM")).toEqual([
          expect.objectContaining({
            rule: "landofile.literal-shell-parameter",
            severity: "warning",
            path: ["services", "web", "labels", "team"],
            suggestion: `If you meant your host's value, write ${repair}.`,
          }),
        ]);
        expect(yield* lint(repair)).toEqual([reads("services", "web", "labels", "team")]);
        const config = yield* context.runCli("lando app:config --format=json", { env });
        expect(config.exitCode, config.stdout).toBe(0);
        expect(JSON.parse(config.stdout).result.landofile.services.web).toMatchObject({
          labels: { team: "docs" },
          build: { args: { TAG: "pre-$TAG-post" } },
          dotenv: { values: { APP_URL: "$APP_URL" } },
          command: ["sh", "-c", "echo $HOME"],
          healthcheck: { url: "https://example.invalid/$PATH" },
        });
      }),
  },
  {
    id: "compose-field-literal-shell-parameter",
    reason:
      "Bare Compose variables in service name and path fields warn with a whole-value rewrite that loads as intended.",
    tags: ["lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const landofile = join(context.testDir, ".lando.yml");
        const env = { NODE_VERSION: "22", PORT: "8099" };
        const write = (service: string) =>
          Effect.promise(() =>
            Bun.write(
              landofile,
              `name: compose-fields\nservices:\n  web:\n    type: lando\n    command: sleep infinity\n${service}\n`,
            ),
          );
        const lint = () => context.runCli("lando app:config:lint --format=json", { env });
        yield* write(
          '    image: alpine\n    volumes:\n      - $PWD/data:/data\n    ports:\n      - "$PORT:80"',
        );
        const warned = yield* lint();
        expect(warned.exitCode).toBe(1);
        expect(JSON.parse(warned.stdout).result.violations).toEqual([
          expect.objectContaining({
            rule: "landofile.validation",
            severity: "error",
            path: ["services", "web", "ports", 0],
            suggestion:
              'Lando reads $PORT as literal text. Write "{{ env.PORT }}:80" to read the host value.',
          }),
          expect.objectContaining({
            rule: "landofile.literal-shell-parameter",
            severity: "warning",
            path: ["services", "web", "volumes", 0],
            suggestion: `If you meant a path in your app directory, write "./data:/data".`,
          }),
        ]);
        yield* write("    image: node:$NODE_VERSION");
        const badImage = yield* lint();
        expect(badImage.exitCode).toBe(1);
        expect(JSON.parse(badImage.stdout).result.violations).toEqual([
          expect.objectContaining({
            rule: "landofile.validation",
            reason: "image.invalid-reference",
            severity: "error",
            path: ["services", "web", "image"],
            scopes: ["fragment", "effective"],
            suggestion:
              'Lando reads $NODE_VERSION as literal text. Write "node:{{ env.NODE_VERSION }}" to read the host value.',
          }),
        ]);
        yield* write(
          '    image: "node:{{ env.NODE_VERSION }}"\n    volumes:\n      - "./data:/data"\n    ports:\n      - "{{ env.PORT }}:80"',
        );
        const repaired = yield* lint();
        expect(repaired.exitCode, repaired.stdout).toBe(0);
        expect(JSON.parse(repaired.stdout).result).toMatchObject({
          valid: true,
          violations: [reads("services", "web", "image"), reads("services", "web", "ports", 0)],
        });
        const config = yield* context.runCli("lando app:config --format=json", { env });
        expect(config.exitCode, config.stdout).toBe(0);
        expect(JSON.parse(config.stdout).result.landofile.services.web).toMatchObject({
          image: "node:22",
          volumes: [{ type: "bind", source: "./data", target: "/data" }],
          ports: [{ target: 80, published: 8099 }],
        });
        const userLint = (user: string, extra: Record<string, string> = {}) =>
          Effect.gen(function* () {
            yield* write(`    image: alpine\n    user: ${user}`);
            const result = yield* context.runCli("lando app:config:lint --format=json", {
              env: { ...env, ...extra },
            });
            expect(result.exitCode).toBe(1);
            return JSON.parse(result.stdout).result.violations;
          });
        expect(yield* userLint('"$UID:$GID"')).toEqual([
          expect.objectContaining({
            path: ["services", "web", "user"],
            scopes: ["fragment", "effective"],
            suggestion:
              'Lando reads $UID and $GID as literal text. Write "{{ env.UID }}:{{ env.GID }}" to read the host value.',
          }),
        ]);
        const produced = yield* userLint('"{{ env.APP_USER }}"', { APP_USER: "$UID:$GID" });
        expect(produced).toEqual([
          expect.objectContaining({ path: ["services", "web", "user"], scopes: ["effective"] }),
        ]);
        expect(produced[0].suggestion ?? "").not.toContain("Lando reads");
      }),
  },
  {
    id: "nested-finding-with-broken-script",
    reason: "A nested include error does not move the script path away from its app-relative base.",
    tags: ["lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const landofile = join(context.testDir, ".lando.yml");
        const fragment = join(context.testDir, "config", "services.yml");
        const script = join(context.testDir, ".lando", "scripts", "bad.bun.sh");
        yield* Effect.promise(() => Bun.write(fragment, "services:\n  web:\n    init: wrong\n"));
        yield* Effect.promise(() => Bun.write(script, "# No front matter\n"));
        yield* Effect.promise(() =>
          Bun.write(
            landofile,
            "name: lint-paths\nincludes: [config/services.yml]\nservices:\n  web:\n    type: nginx\n    environment:\n      DB_HOST: $DB_HOST\n",
          ),
        );
        const mixed = yield* context.runCli("lando app:config:lint --format=json");
        expect(mixed.exitCode).toBe(1);
        const mixedResult = JSON.parse(mixed.stdout).result;
        expect(mixedResult).toMatchObject({
          file: fragment,
          landofile,
          valid: false,
          violations: expect.arrayContaining([
            expect.objectContaining({
              rule: "landofile.literal-shell-parameter",
              severity: "warning",
              source: expect.objectContaining({ file: landofile }),
            }),
            expect.objectContaining({
              severity: "error",
              source: expect.objectContaining({ file: fragment }),
            }),
            expect.objectContaining({
              rule: "script.front-matter",
              severity: "error",
              source: expect.objectContaining({ file: script }),
            }),
          ]),
        });
        const text = yield* context.runCli("lando app:config:lint");
        expect(text.exitCode).toBe(1);
        expect(text.stdout.split("\n")[0]).toBe(`${fragment}: 4 config lint findings (across 3 files).`);
        expect(text.stdout).toContain("  .lando/scripts/bad.bun.sh: error [script.front-matter]");
      }),
  },
  {
    id: "malformed-image-reference",
    reason: "Malformed service image references fail lint and start validation before provider pull.",
    tags: ["lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const landofile = join(context.testDir, ".lando.yml");
        for (const image of ["Node:22", "node:latest:x"]) {
          yield* Effect.promise(() =>
            Bun.write(
              landofile,
              `name: bad-image\nservices:\n  web:\n    type: lando\n    image: ${JSON.stringify(image)}\n    command: sleep infinity\n`,
            ),
          );
          const lint = yield* context.runCli("lando app:config:lint --format=json");
          expect(lint.exitCode).toBe(1);
          expect(JSON.parse(lint.stdout).result).toMatchObject({
            valid: false,
            violations: [
              expect.objectContaining({
                rule: "landofile.validation",
                reason: "image.invalid-reference",
                severity: "error",
                path: ["services", "web", "image"],
                scopes: ["fragment", "effective"],
              }),
            ],
          });
          const start = yield* context.runCli("lando start --format=json");
          expect(start.exitCode).toBe(1);
          const resultFrame = start.stdout
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
            .find((frame) => frame._tag === "result");
          expect(resultFrame?.envelope?.error).toMatchObject({
            _tag: "LandofileValidationError",
            issues: [
              expect.objectContaining({
                reason: "image.invalid-reference",
                path: ["services", "web", "image"],
              }),
            ],
          });
        }
      }),
  },
  {
    id: "secret-and-extension-authoring-parity",
    reason:
      "Misplaced secret references and x-* extension values fail at both fragment and effective scopes.",
    tags: ["lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const landofile = join(context.testDir, ".lando.yml");
        yield* Effect.promise(() =>
          Bun.write(
            landofile,
            [
              "name: parity-demo",
              'x-note: "${HOME}"',
              "services:",
              "  web:",
              "    type: nginx",
              '    command: "echo ${secret:API_TOKEN}"',
              "",
            ].join("\n"),
          ),
        );
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode).toBe(1);
        expect(JSON.parse(lint.stdout).result.violations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              rule: "landofile.load",
              reason: "unsupported-expression",
              severity: "error",
              path: ["x-note"],
              scopes: ["fragment", "effective"],
            }),
            expect.objectContaining({
              rule: "landofile.load",
              reason: "unsupported-secret-reference",
              severity: "error",
              path: ["services", "web", "command"],
              scopes: ["fragment", "effective"],
            }),
          ]),
        );
      }),
  },
  {
    id: "depends-on-overlay-missing-condition",
    reason: "An unrelated base depends_on list entry does not synthesize a condition for a local map entry.",
    tags: ["lint"],
    layer: "scenario",
    run: (context) =>
      Effect.gen(function* () {
        const landofile = join(context.testDir, ".lando.yml");
        const local = join(context.testDir, ".lando.local.yml");
        yield* Effect.promise(() =>
          Bun.write(
            landofile,
            [
              "name: depends-overlay",
              "services:",
              "  cache:",
              "    type: redis:7",
              "  db:",
              "    type: postgres:16",
              "  web:",
              "    type: nginx",
              "    depends_on:",
              "      - cache",
              "",
            ].join("\n"),
          ),
        );
        yield* Effect.promise(() =>
          Bun.write(local, "services:\n  web:\n    depends_on:\n      db:\n        restart: true\n"),
        );
        const lint = yield* context.runCli("lando app:config:lint --format=json");
        expect(lint.exitCode).toBe(1);
        expect(JSON.parse(lint.stdout).result.violations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              rule: "landofile.validation",
              severity: "error",
              path: ["services", "web", "depends_on", "db", "condition"],
              source: expect.objectContaining({ file: local }),
            }),
          ]),
        );
      }),
  },
];
